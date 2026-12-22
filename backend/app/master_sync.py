"""Review and apply a later version of a master workbook without replacing shipments."""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections import Counter, OrderedDict, defaultdict, deque
from contextlib import closing, suppress
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path
from stat import S_ISREG
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import load_only
from sqlalchemy.orm.exc import StaleDataError

from app.analysts import MASTER_ANALYST_CODES
from app.api import DB, Actor, MasterWriter, edit_reference, shipment_supplier_values
from app.auth import can_edit_masters, consolidated
from app.catalogs import COMPANY_CODES
from app.finance import audit_event
from app.invoice_excel import invoice_date
from app.locking import lock_rows
from app.master_excel import (
    AUTOMATIC,
    ERROR_VALUES,
    ROW_MARKERS,
    STATUSES,
    Headers,
    inspect_sheet,
    key,
    original_row,
    qualified_operation,
    reference_year,
    value_from_cell,
)
from app.master_formulas import formula_catalog
from app.master_import import (
    Row,
    add_shipments,
    chunks,
    existing_keys,
    master_owner,
    resolve_references,
    row_from_excel,
)
from app.master_layouts import LAYOUTS, layout_code, merge_master_data, stored_master_data
from app.master_sequences import positive_sequence
from app.master_uploads import UPLOAD_TTL, WorkbookUpload
from app.models import MasterPendingWorkbook, Shipment, Supplier, User
from app.observability import logger
from app.references import (
    DEPARTMENTS,
    LEGACY_PROCESSES,
    PROCESSES,
    normalize_reference,
    operation_classification,
)
from app.schemas import Schema
from app.xlsx import MAX_MASTER_FILE, open_workbook

router = APIRouter(prefix="/api/v1/masters/import/workbook", tags=["Master import"])
RULE = "MASTER_XLSX_UPDATE_V2"
STATUSES_REVIEW = ("NEW", "UPDATE", "UNCHANGED", "REVIEW")
EXPIRY = 30 * 60
MAX_REVIEWS = 8
MAX_CACHED_BYTES = 64 * 1024 * 1024
TEMPLATE_DEFAULTS = {
    "MAG": {"company_code": "MXG", "operation_code": "LAND IMPO"},
    "ALEXA": {"master.extra_charges": "0"},
    "NAT": {"master.currency": "USD"},
}


class WorkbookSelection(Schema):
    owner_id: UUID
    sheet: Annotated[str, Field(max_length=100)] | None = None
    default_company: Annotated[str, Field(pattern="^(MXG|MXT)$")] | None = None


class UploadOptions(WorkbookSelection):
    filename: Annotated[str, Field(min_length=1, max_length=255)]


class StartWorkbookUpload(UploadOptions):
    size: Annotated[int, Field(gt=0, le=MAX_MASTER_FILE)]


class ConfirmWorkbook(Schema):
    review_token: UUID


@dataclass
class ExcelRow:
    number: int
    reference: str
    normalized: str
    sec: int
    source: dict
    hidden: bool = False

    @property
    def cells(self):
        return self.source["original_cells"]


@dataclass
class Workbook:
    choices: list[str]
    sheet: str | None
    headers: Headers | None = None
    date1904: bool = False
    rows: list[ExcelRow] = field(default_factory=list)
    template_rows: int = 0
    catalog: dict = field(default_factory=dict)


@dataclass
class RowPlan:
    row: ExcelRow
    status: str = "UNCHANGED"
    target: Shipment | None = None
    insert: Row | None = None
    fields: dict = field(default_factory=dict)
    changes: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def will_insert(self):
        return self.insert is not None and self.insert.status == "READY"

    @property
    def will_update(self):
        return self.target is not None and bool(self.fields)

    def public(self):
        return {
            "row": self.row.number,
            "reference": self.row.reference,
            "sec": self.row.sec or None,
            "status": self.status,
            "review_state": None,
            "changes": self.changes,
            "issues": [],
            "warnings": self.warnings,
        }


@dataclass
class Review:
    actor_id: UUID
    code: str
    options: UploadOptions
    workbook: Workbook
    source: dict
    expected: str
    expires: float = field(default_factory=lambda: monotonic() + EXPIRY)


class WorkbookReviews:
    """Keep confirmation tokens and reuse parsed rows for identical workbook bytes."""

    def __init__(self):
        self.uploads = asyncio.Semaphore(2)
        self.lock = Lock()
        self.items = {}
        self.parsed = OrderedDict()
        self.parsed_bytes = 0

    def get_parsed(self, cache_key):
        with self.lock:
            if cache_key in self.parsed:
                self.parsed.move_to_end(cache_key)
                return self.parsed[cache_key][0]
        return None

    def remember_parsed(self, cache_key, workbook):
        # Account for string storage as well as the row and cell dictionaries.
        size = sum(
            512 + 96 * len(row.cells) + sum(4 * len(value) for value in row.cells.values())
            for row in workbook.rows
        )
        if size > MAX_CACHED_BYTES:
            return
        with self.lock:
            if cache_key in self.parsed:
                self.parsed.move_to_end(cache_key)
                return
            while len(self.parsed) >= MAX_REVIEWS or self.parsed_bytes + size > MAX_CACHED_BYTES:
                _, (_, dropped_size) = self.parsed.popitem(last=False)
                self.parsed_bytes -= dropped_size
            self.parsed[cache_key] = workbook, size
            self.parsed_bytes += size

    def purge_expired(self):
        now = monotonic()
        for token, review in list(self.items.items()):
            if review.expires <= now:
                del self.items[token]

    def save(self, review):
        token = uuid4()
        with self.lock:
            self.purge_expired()
            for other, value in list(self.items.items()):
                if (value.actor_id, value.options.owner_id) == (
                    review.actor_id,
                    review.options.owner_id,
                ):
                    del self.items[other]
            if len(self.items) >= MAX_REVIEWS:
                del self.items[next(iter(self.items))]
            self.items[token] = review
        return token

    def get(self, token, actor_id):
        with self.lock:
            self.purge_expired()
            value = self.items.get(token)
            if value and value.actor_id == actor_id:
                return value
        raise HTTPException(409, "La revisión caducó. Pulsa Revisar Excel para volver a comparar.")

    def discard(self, token):
        with self.lock:
            self.items.pop(token, None)


def source_sec(cells, formulas, column):
    if column and column not in formulas:
        return positive_sequence(cells.get(column))
    return 0


def read_workbook(path, options, code):
    with open_workbook(path) as workbook:
        choices = {}
        preferred = None
        for name in sorted(workbook.sheets, key=lambda name: key(name) != "MASTER TEMPLATE"):
            if key(name) in MASTER_ANALYST_CODES and key(name) != code:
                continue
            with closing(workbook.rows(name)) as stream:
                headers = inspect_sheet(stream, LAYOUTS[code])
            if headers:
                choices[name] = headers
                if key(name) == "MASTER TEMPLATE":
                    preferred = name
                    if not options.sheet:
                        break
        if not choices:
            raise ValueError("No se encontró una hoja con Referencia y columnas de este master.")
        sheet = options.sheet or preferred or (next(iter(choices)) if len(choices) == 1 else None)
        if sheet is None:
            return Workbook(list(choices), None)
        if sheet not in choices:
            raise ValueError("La hoja seleccionada no corresponde a este master.")
        headers = choices[sheet]
        if headers.ambiguous:
            raise ValueError(
                "Encabezados repetidos o ambiguos: " + ", ".join(headers.ambiguous[:8])
            )

        sheet_rows, numbers = [], set()
        reference_column = headers.mapping["reference_raw"]["column"]
        sec_column = headers.mapping.get("master.sec", {}).get("column")
        marker_columns = {
            item["column"] for name, item in headers.mapping.items() if name in ROW_MARKERS
        }
        defaults = TEMPLATE_DEFAULTS.get(code, {}) if key(sheet) == "MASTER TEMPLATE" else {}
        template_values = (
            {headers.mapping[name]["column"]: value for name, value in defaults.items()}
            if defaults.keys() <= headers.mapping.keys()
            else {}
        )
        template_rows = 0
        for number, element in workbook.row_elements(sheet):
            if number <= headers.row:
                continue
            reference, literals = workbook.row_inputs(element, reference_column, marker_columns)
            if not reference:
                if not literals:
                    continue
                if literals == template_values:
                    template_rows += 1
                    continue
            if number in numbers:
                raise ValueError("Hay números de fila repetidos en la hoja.")
            numbers.add(number)
            cells, formulas = workbook.cell_values(element)
            normalized = normalize_reference(reference) if len(reference) <= 160 else ""
            if reference in ERROR_VALUES or len(normalized) > 160:
                normalized = ""
            sheet_rows.append(
                ExcelRow(
                    number,
                    reference[:160],
                    normalized,
                    source_sec(cells, formulas, sec_column),
                    original_row(cells, formulas, headers),
                    hidden=element.get("hidden") in {"1", "true"},
                )
            )
        return Workbook(
            list(choices),
            sheet,
            headers,
            workbook.date1904,
            sheet_rows,
            template_rows,
            formula_catalog(workbook, code),
        )


def snapshot(shipment):
    return (shipment.source_metadata or {}).get("master_import", {})


def stored_columns(source, layout, cache):
    labels = source.get("original_headers")
    if not labels:
        return {f["key"]: f["source_column"] for f in layout["fields"] if "source_column" in f}
    signature = tuple(labels.items())
    if signature not in cache:
        detected = inspect_sheet([(1, labels, {})], layout)
        cache[signature] = (
            {name: match["column"] for name, match in detected.mapping.items()} if detected else {}
        )
    return cache[signature]


def typed_value(raw, field, date1904):
    if raw:
        raw = str(raw).replace("\r\n", "\n").replace("\r", "\n")
    value = value_from_cell(raw, field, date1904)
    if value is None:
        return None
    name = field["key"]
    if name in ("company_code", "business_unit", "process_code", "department_code"):
        return value.upper()
    if name == "operation_code":
        return qualified_operation(value)
    if name == "reference_year":
        return reference_year(value, None)
    if name == "status":
        return STATUSES.get(key(value), value)
    if field["kind"] == "date" and not name.startswith("master."):
        return date.fromisoformat(value)
    if field.get("options") and name.startswith("master."):
        return value.upper()
    return value


def describe(plan, label, old, new):
    plan.changes.append(
        {
            "field": label,
            "before": str(old) if old is not None else None,
            "after": str(new) if new is not None else None,
        }
    )


def excel_date_column(definition):
    # Customs appointments can contain a date, a time, or a literal note.
    return definition["kind"] == "date" or definition["key"] == "master.customs_appointment"


def excel_date_display(raw, date1904, *, preserve_time=False):
    if raw and raw.partition(".")[0].isdigit():
        with suppress(ValueError, OverflowError):
            value = invoice_date(raw, date1904)
            fraction = float(raw) % 1
            if preserve_time and fraction:
                appointment = datetime.fromisoformat(value) + timedelta(days=fraction)
                return appointment.isoformat(sep=" ", timespec="seconds")
            return value
    return raw


def excel_row_source(row, workbook, source, previous=None, columns=None):
    previous = previous or {}
    prior_cells = previous.get("original_cells", {})
    edited = set(previous.get("edited_fields", ()))
    display = {}
    for name, definition in workbook.headers.mapping.items():
        raw = row.cells.get(definition["column"])
        if name in edited:
            if raw == prior_cells.get(columns.get(name)):
                continue
            edited.remove(name)
        value = raw
        if excel_date_column(definition):
            value = excel_date_display(
                raw, workbook.date1904, preserve_time=name == "master.customs_appointment"
            )
        display[name] = value
    return {
        **source,
        **row.source,
        "row": row.number,
        "excel_format": 1,
        "sec_sort": positive_sequence(display.get("master.sec")) or None,
        "excel_values": display,
        "edited_fields": sorted(edited),
    }


def plan_updates(plan, owner, workbook, source, previous, columns, linked, suppliers, rename):
    row, shipment = plan.row, plan.target
    previously_invalid = set(previous.get("unapplied_fields", ()))
    prior = previous.get("original_cells", {})
    if rename:
        plan.fields["reference_raw"] = row.reference
        describe(plan, "Referencia", shipment.reference_raw, row.reference)
    master = stored_master_data(shipment)
    new_master = {}
    for name, definition in workbook.headers.mapping.items():
        if name == "reference_raw" or name in AUTOMATIC:
            continue
        raw = row.cells.get(definition["column"])
        old_excel = None if name in previously_invalid else prior.get(columns.get(name))
        if not str(raw or "").strip():
            continue
        try:
            value = typed_value(raw, definition, workbook.date1904)
            if raw == old_excel and workbook.date1904 == previous.get("date1904", False):
                continue
            if old_excel:
                try:
                    if value == typed_value(old_excel, definition, previous.get("date1904", False)):
                        continue
                except ValueError:
                    pass
            if name == "company_code" and (
                value not in COMPANY_CODES or (linked and value != shipment.company_code)
            ):
                raise ValueError("usa MXG o MXT y conserva la empresa de la familia de movimientos")
            if name == "process_code" and value not in PROCESSES | LEGACY_PROCESSES:
                raise ValueError("indica un proceso del catálogo")
            if name == "department_code" and value not in DEPARTMENTS:
                raise ValueError("indica un departamento del catálogo")
            if name == "reference_year" and not 2000 <= value <= 2099:
                raise ValueError("indica un año de 2000 a 2099")
            if name.startswith("master."):
                param = name[7:]
                current = master.get(param)
                if value != current:
                    if definition.get("options") and value not in {
                        choice["value"] for choice in definition["options"]
                    }:
                        raise ValueError("selecciona una opción de la lista")
                    new_master[param] = (definition["label"], current, value)
            else:
                param = name
                current = getattr(shipment, name)
                if definition["kind"] == "supplier":
                    param = name.removesuffix("_id") + "_name"
                    current = getattr(shipment, param) or suppliers.get(current)
                if current != value:
                    width = getattr(Shipment.__table__.c[param].type, "length", None)
                    if width and isinstance(value, str) and len(value) > width:
                        raise ValueError("el valor excede el tamaño de la columna operativa")
                    plan.fields[param] = value
                    describe(plan, definition["label"], current, value)
        except ValueError:
            # Keep the literal Excel value even if it cannot populate a typed field.
            continue

    if new_master:
        try:
            plan.fields["master_data"] = merge_master_data(
                owner, shipment.master_data, {name: spec[2] for name, spec in new_master.items()}
            )
            for label, old, new in new_master.values():
                describe(plan, label, old, new)
        except ValueError:
            pass

    if sec := workbook.headers.mapping.get("master.sec"):
        raw_sec = row.cells.get(sec["column"])
        if "sec" not in master or master["sec"] != raw_sec:
            plan.fields["master_data"] = {
                **plan.fields.get("master_data", shipment.master_data),
                "sec": raw_sec,
            }

    mapped = {item["column"] for item in workbook.headers.mapping.values()}
    previous_labels = {
        key(value): column for column, value in previous.get("original_headers", {}).items()
    }
    for column, value in row.cells.items():
        if column in mapped or not str(value).strip():
            continue
        header = workbook.headers.labels.get(column)
        before = prior.get(previous_labels.get(key(header), column))
        if value != before:
            describe(plan, f"Excel · {header or column}", before, value)

    latest = excel_row_source(row, workbook, source, previous, columns)
    if plan.changes or (prior and prior != row.cells):
        plan.status = "UPDATE"
    if plan.fields or any(previous.get(k) != v for k, v in latest.items() if k != "sha256"):
        plan.fields["source_metadata"] = {
            **(shipment.source_metadata or {}),
            "master_import": latest,
        }


def source_identity(cells, reference_column, sec_column):
    return ((cells.get(reference_column) or "").strip(), (cells.get(sec_column) or "").strip())


def match_workbook_rows(workbook, originals, same_file):
    """Pair source rows one-to-one, including repeated or blank references and SEC."""
    reference = workbook.headers.mapping["reference_raw"]["column"]
    sec = workbook.headers.mapping.get("master.sec", {}).get("column")
    incoming, previous = defaultdict(list), defaultdict(list)
    for row in workbook.rows:
        incoming[source_identity(row.cells, reference, sec)].append(row)
    for uid in same_file:
        stored, columns = originals[uid]
        identity = source_identity(
            stored.get("original_cells", {}),
            columns.get("reference_raw"),
            columns.get("master.sec"),
        )
        previous[identity].append(uid)

    matches = {}
    for identity, rows in incoming.items():
        saved = previous.get(identity)
        if not saved:
            continue
        saved.sort(key=lambda uid: (originals[uid][0].get("row") or 0, uid))
        by_cells = defaultdict(deque)
        for uid in saved:
            cells = originals[uid][0].get("original_cells", {})
            by_cells[tuple(sorted(cells.items()))].append(uid)
        used = set()
        for row in rows:
            if candidates := by_cells.get(tuple(sorted(row.cells.items()))):
                matches[row.number] = candidates.popleft()
                used.add(matches[row.number])
        by_number = {originals[uid][0].get("row"): uid for uid in saved if uid not in used}
        for row in rows:
            if row.number not in matches and row.number in by_number:
                matches[row.number] = by_number[row.number]
                used.add(matches[row.number])
        remaining = (uid for uid in saved if uid not in used)
        for row, uid in zip((r for r in rows if r.number not in matches), remaining, strict=False):
            matches[row.number] = uid
    return matches


def make_plan(session, owner, workbook, options, source, units, *, lock=False):
    statement = select(Shipment).where(Shipment.owner_id == owner.id).order_by(Shipment.id)
    shipments = {
        row.id: row
        for row in session.scalars(lock_rows(statement, Shipment) if lock else statement)
    }
    children = set(
        session.scalars(
            select(Shipment.parent_shipment_id).where(
                Shipment.owner_id == owner.id, Shipment.parent_shipment_id.is_not(None)
            )
        )
    )
    supplier_ids = {
        supplier
        for row in shipments.values()
        for supplier in (row.carrier_broker_id, row.shipping_line_id)
        if supplier
    }
    supplier_names = {}
    for batch in chunks(supplier_ids):
        supplier_names.update(
            session.execute(
                select(Supplier.id, Supplier.legal_name).where(Supplier.id.in_(batch))
            ).all()
        )
    keys = Counter(row.normalized for row in workbook.rows if row.normalized)
    secs = Counter(row.sec for row in workbook.rows if row.sec)
    matches = existing_keys(session, keys)
    layout = LAYOUTS[layout_code(owner)]
    cache, originals, original_secs = {}, {}, {}
    by_sec = defaultdict(set)
    same_file = []
    for shipment in shipments.values():
        previous = snapshot(shipment)
        columns = stored_columns(previous, layout, cache)
        originals[shipment.id] = previous, columns
        sec = source_sec(
            previous.get("original_cells", {}),
            previous.get("formula_columns", ()),
            columns.get("master.sec"),
        )
        original_secs[shipment.id] = sec
        if (
            str(previous.get("filename", "")).casefold() == options.filename.casefold()
            and previous.get("sheet") == workbook.sheet
        ):
            same_file.append(shipment.id)
            if sec:
                by_sec[sec].add(shipment.id)

    exact = match_workbook_rows(workbook, originals, same_file)
    used = set(exact.values())

    plans, new = [], []
    for row in workbook.rows:
        plan = RowPlan(row)
        plans.append(plan)
        target = exact.get(row.number)
        rename = False
        known = matches.get(row.normalized, set())
        if target is None:
            local = known & shipments.keys()
            direct = {
                uid
                for uid in local
                if normalize_reference(shipments[uid].reference_raw or "") == row.normalized
            }
            sec_matches = by_sec.get(row.sec, set())
            sec_target = (
                next(iter(sec_matches)) if len(sec_matches) == 1 and secs[row.sec] == 1 else None
            )
            eligible = (direct or local) - used
            if eligible and (sec_target is None or sec_target in eligible):
                by_reference_sec = {
                    uid for uid in eligible if row.sec and original_secs[uid] == row.sec
                }
                if len(by_reference_sec) == 1 and secs[row.sec] == 1:
                    target = next(iter(by_reference_sec))
                elif len(eligible) == 1 and keys[row.normalized] == 1:
                    target = next(iter(eligible))
            elif (
                not known
                and row.normalized
                and keys[row.normalized] == 1
                and sec_target is not None
                and sec_target not in used
                and not (shipments[sec_target].parent_shipment_id or sec_target in children)
                and normalize_reference(shipments[sec_target].reference_raw or "") not in keys
            ):
                target = sec_target
                rename = True

        if target is None:
            plan.insert = row_from_excel(
                row.number,
                row.cells,
                row.source["formula_columns"],
                workbook.headers,
                owner,
                units,
                options.default_company,
                workbook.date1904,
                allow_cell_errors=True,
                preserve_row=True,
            )
            plan.insert.source = excel_row_source(row, workbook, source)
            plan.status = "NEW"
            new.append(plan)
            continue

        plan.target = shipments[target]
        used.add(target)
        previous, columns = originals[target]
        if (
            target in known
            and normalize_reference(plan.target.reference_raw or "") != row.normalized
        ):
            plan.warnings.append(
                "Coincide con un alias histórico. Se conserva la referencia actual."
            )
        plan_updates(
            plan,
            owner,
            workbook,
            source,
            previous,
            columns,
            bool(plan.target.parent_shipment_id or target in children),
            supplier_names,
            rename=rename,
        )

    resolve_references(
        session,
        owner,
        [plan.insert for plan in new],
        allow_repeated=True,
        parent_updates={p.target.id: p.fields for p in plans if p.will_update},
    )
    for plan in new:
        insert = plan.insert
        if insert.status != "READY":
            # A source row is still a shipment when its family cannot be linked.
            insert.parent_id = insert.root_key = insert.movement = None
            insert.duplicate = False
            insert.problems.clear()
        plan.warnings.extend(insert.warnings)
    return plans


def pending_key(source):
    identity = [source["filename"].casefold(), source["sheet"]]
    return hashlib.sha256(json.dumps(identity, ensure_ascii=False).encode()).hexdigest()


def workbook_snapshot(plans, source, workbook):
    return {
        "filename": source["filename"],
        "sheet": source["sheet"],
        "sha256": source["sha256"],
        "date1904": workbook.date1904,
        "headers": workbook.headers.labels,
        "header_row": workbook.headers.row,
        "reference_column": workbook.headers.mapping["reference_raw"]["column"],
        "sec_column": workbook.headers.mapping.get("master.sec", {}).get("column"),
        "date_columns": [
            definition["column"]
            for definition in workbook.headers.mapping.values()
            if excel_date_column(definition)
        ],
        "formula_catalog": workbook.catalog,
        "excel_rows": len(plans),
        "rows": [
            {
                "row": plan.row.number,
                "reference": plan.row.reference,
                "sec": plan.row.sec or None,
                "hidden": plan.row.hidden,
                "review_state": None,
                "issues": [],
                "values": plan.row.cells,
                "formula_columns": plan.row.source["formula_columns"],
            }
            for plan in plans
        ],
    }


def workbook_changed(saved, latest, pending_count):
    return saved is None or saved.row_count != pending_count or saved.snapshot != latest


def review_summary(workbook, pending):
    return {
        "ignored_template": workbook.template_rows,
        "excel_rows": pending["excel_rows"],
        "saved_with_issues": 0,
        "needs_action": 0,
    }


def signature(plans, saved_pending):
    rows = [
        [
            p.row.number,
            p.status,
            p.target.id if p.target else None,
            p.target.row_version if p.target else None,
            p.changes,
            (p.insert.parent_id, p.insert.root_key) if p.will_insert else None,
        ]
        for p in plans
    ]
    revision = saved_pending.row_version if saved_pending else None
    return hashlib.sha256(
        json.dumps([revision, rows], default=str, ensure_ascii=False).encode()
    ).hexdigest()


@router.get("/pending")
def pending_workbooks(owner_id: UUID, session: DB, user: Actor):
    if owner_id != user.id and not consolidated(user):
        raise HTTPException(403, "Selecciona un master de tu área de acceso.")
    books = session.scalars(
        select(MasterPendingWorkbook.snapshot)
        .where(MasterPendingWorkbook.owner_id == owner_id, MasterPendingWorkbook.row_count > 0)
        .order_by(MasterPendingWorkbook.updated_at.desc(), MasterPendingWorkbook.source_key)
    )
    return [
        {
            **{key: book[key] for key in ("filename", "sheet", "date1904", "headers")},
            "rows": [
                row for row in book["rows"] if "excel_rows" not in book or row.get("review_state")
            ],
        }
        for book in books
    ]


@router.get("/sheets/{source_key}")
def excel_sheet(source_key: str, owner_id: UUID, session: DB, user: Actor):
    if owner_id != user.id and not consolidated(user):
        raise HTTPException(403, "Selecciona un master de tu área de acceso.")
    stored = session.scalar(
        select(MasterPendingWorkbook.snapshot).where(
            MasterPendingWorkbook.owner_id == owner_id,
            MasterPendingWorkbook.source_key == source_key,
            MasterPendingWorkbook.snapshot["excel_rows"].as_integer().is_not(None),
        )
    )
    if stored is None:
        raise HTTPException(
            404, "Esta hoja todavía no está guardada. Actualiza el master desde Excel."
        )
    appointment_columns = {
        column for column, label in stored["headers"].items() if key(label) == "CITA DESPACHO"
    }
    stored["date_columns"] = list(dict.fromkeys([*stored["date_columns"], *appointment_columns]))
    for row in stored["rows"]:
        dates = {}
        for column in stored["date_columns"]:
            raw = row["values"].get(column, "")
            value = excel_date_display(
                raw, stored["date1904"], preserve_time=column in appointment_columns
            )
            if value != raw:
                dates[column] = value
        if dates:
            row["display_dates"] = dates
    return stored


def preview_workbook(app, actor_id, code, options, workbook, digest, *, include_rows=True):
    response = {
        "sheets": workbook.choices,
        "sheet": workbook.sheet,
        "rows": [],
        "review_token": None,
    }
    if workbook.sheet is None:
        return response
    source = {
        "filename": options.filename,
        "sheet": workbook.sheet,
        "sha256": digest,
        "date1904": workbook.date1904,
    }
    with app.state.session_factory() as session:
        actor = session.get(User, actor_id)
        if not actor or not actor.is_active or not can_edit_masters(actor):
            raise HTTPException(403, "Tu acceso al master cambió durante la revisión.")
        owner = master_owner(session, actor, options.owner_id)
        if layout_code(owner) != code:
            raise HTTPException(409, "Cambió el master seleccionado. Vuelve a revisar.")
        saved_pending = session.get(
            MasterPendingWorkbook,
            (owner.id, pending_key(source)),
            options=[load_only(MasterPendingWorkbook.row_count, MasterPendingWorkbook.row_version)],
        )
        if not workbook.rows and saved_pending is None:
            raise HTTPException(422, "La hoja no contiene filas con datos.")
        plans = make_plan(
            session, owner, workbook, options, source, app.state.settings.business_units
        )
        counts = Counter(plan.status for plan in plans)
        latest = workbook_snapshot(plans, source, workbook)
        token = None
        if any(p.will_insert or p.will_update for p in plans) or workbook_changed(
            saved_pending, latest, counts["REVIEW"]
        ):
            token = app.state.workbook_reviews.save(
                Review(actor_id, code, options, workbook, source, signature(plans, saved_pending))
            )
        return {
            **response,
            "review_token": token,
            "header_row": workbook.headers.row,
            "columns": [
                {"column": f["column"], "source": f["header"], "target": f["label"]}
                for name, f in workbook.headers.mapping.items()
                if name not in AUTOMATIC
            ],
            "ignored_columns": workbook.headers.ignored,
            "counts": {status: counts[status] for status in STATUSES_REVIEW},
            **review_summary(workbook, latest),
            "rows": [plan.public() for plan in plans] if include_rows else [],
        }


def check_workbook_name(code, filename):
    mentions = set(key(Path(filename).stem).split()) & MASTER_ANALYST_CODES.keys()
    if code not in LAYOUTS or (len(mentions) == 1 and code not in mentions):
        raise HTTPException(
            422, "El archivo corresponde a otro master. Revisa el responsable seleccionado."
        )


def upload_access(session, user, options):
    actor_id = user.id
    owner = master_owner(session, user, options.owner_id)
    code = layout_code(owner)
    check_workbook_name(code, options.filename)
    session.rollback()  # Release SQLite's transaction before streaming or parsing the workbook.
    return actor_id, code


def workbook_options(options: UploadOptions):
    filename = options.filename.replace("\\", "/").rsplit("/", 1)[-1]
    if not filename.lower().endswith(".xlsx"):
        raise HTTPException(422, "Selecciona un archivo .xlsx.")
    return options.model_copy(update={"filename": filename})


def review_upload(app, actor_id, code, options, path, digest, *, include_rows=True):
    if digest is None:
        with path.open("rb") as content:
            digest = hashlib.file_digest(content, "sha256").hexdigest()
    store = app.state.workbook_reviews
    cache_key = (code, options.sheet, digest)
    workbook = store.get_parsed(cache_key)
    if workbook is None:
        try:
            workbook = read_workbook(path, options, code)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        store.remember_parsed(cache_key, workbook)
    return preview_workbook(
        app, actor_id, code, options, workbook, digest, include_rows=include_rows
    )


def source_access(session, user, selection, sources):
    actor_id = user.id
    owner = master_owner(session, user, selection.owner_id)
    code = layout_code(owner)
    source = sources.get(code)
    if source is None:
        raise HTTPException(422, "Este master todavía no tiene un Excel asociado.")
    check_workbook_name(code, source.name)
    options = UploadOptions(filename=source.name, **selection.model_dump())
    session.rollback()
    return actor_id, code, options, source


def source_version(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def review_source(app, actor_id, code, options, source, *, include_rows=True):
    with TemporaryDirectory(prefix="master-xlsx-") as temporary:
        path = Path(temporary) / "workbook.xlsx"
        digest, total = hashlib.sha256(), 0
        try:
            before = source.stat()
            if not S_ISREG(before.st_mode):
                raise HTTPException(422, "La ruta del master debe apuntar a un archivo .xlsx.")
            if before.st_size > MAX_MASTER_FILE:
                raise HTTPException(413, "El archivo supera 128 MB.")
            with source.open("rb") as workbook, path.open("wb") as output:
                while block := workbook.read(1024 * 1024):
                    total += len(block)
                    if total > MAX_MASTER_FILE:
                        raise HTTPException(413, "El archivo supera 128 MB.")
                    digest.update(block)
                    output.write(block)
            if total != before.st_size or source_version(before) != source_version(source.stat()):
                raise HTTPException(409, "El Excel cambió mientras se leía. Vuelve a actualizar.")
        except FileNotFoundError:
            raise HTTPException(
                422, "No se encontró el Excel asociado. Revisa la ruta configurada en el servidor."
            ) from None
        except OSError:
            raise HTTPException(
                422, "No se pudo leer el Excel asociado. Revisa el acceso a la carpeta compartida."
            ) from None
        return review_upload(
            app, actor_id, code, options, path, digest.hexdigest(), include_rows=include_rows
        )


@router.post("/source-preview")
async def preview_source(
    data: WorkbookSelection,
    request: Request,
    session: DB,
    user: MasterWriter,
    include_rows: bool = True,
):
    app = request.app
    target = await run_in_threadpool(
        source_access, session, user, data, app.state.settings.master_excel_sources
    )
    async with app.state.workbook_reviews.uploads:
        return await run_in_threadpool(review_source, app, *target, include_rows=include_rows)


@router.post("/uploads/{upload_id}")
async def start_upload(
    upload_id: UUID, data: StartWorkbookUpload, request: Request, session: DB, user: MasterWriter
):
    options = workbook_options(UploadOptions(**data.model_dump(exclude={"size"})))
    actor_id, code = await run_in_threadpool(upload_access, session, user, options)
    return request.app.state.workbook_uploads.begin(
        upload_id, actor_id, code, options, data.size
    ).progress()


async def process_upload(app, upload: WorkbookUpload):
    try:
        async with app.state.workbook_reviews.uploads:
            upload.preview = await run_in_threadpool(
                review_upload, app, upload.actor_id, upload.code, upload.options, upload.path, None
            )
    except HTTPException as error:
        upload.error = {"status": error.status_code, "detail": error.detail}
    except Exception as error:
        logger.error("No se pudo revisar la carga del master (%s).", type(error).__name__)
        upload.error = {"status": 500, "detail": "No se pudo revisar el Excel. Intenta de nuevo."}
    finally:
        upload.expires = monotonic() + UPLOAD_TTL
        with suppress(OSError):
            upload.path.unlink(missing_ok=True)


@router.post("/uploads/{upload_id}/part")
async def upload_part(
    upload_id: UUID,
    offset: Annotated[int, Query(ge=0)],
    request: Request,
    session: DB,
    user: MasterWriter,
):
    actor_id = user.id
    await run_in_threadpool(session.rollback)
    uploads = request.app.state.workbook_uploads
    expected = uploads.get(upload_id, actor_id).part_length(offset)
    content = bytearray()
    async for block in request.stream():
        if len(content) + len(block) > expected:
            raise HTTPException(413, "El bloque del Excel supera el tamaño esperado.")
        content.extend(block)
    upload = uploads.get(upload_id, actor_id)
    upload.append(offset, content)
    if upload.received == upload.size and upload.task is None:
        upload.task = asyncio.create_task(process_upload(request.app, upload))
    return upload.progress()


@router.get("/uploads/{upload_id}")
async def upload_status(upload_id: UUID, request: Request, session: DB, user: MasterWriter):
    upload = request.app.state.workbook_uploads.get(upload_id, user.id)
    if upload.error:
        return {"state": "failed", "error": upload.error}
    if upload.preview is not None:
        await run_in_threadpool(master_owner, session, user, upload.options.owner_id)
        return {"state": "ready", "preview": upload.preview}
    return {"state": "processing" if upload.task is not None else "uploading"}


@router.post("/preview")
async def preview(
    request: Request, session: DB, user: MasterWriter, options: Annotated[UploadOptions, Query()]
):
    options = workbook_options(options)
    actor_id, code = await run_in_threadpool(upload_access, session, user, options)
    size = request.headers.get("content-length")
    if size and size.isdecimal() and int(size) > MAX_MASTER_FILE:
        raise HTTPException(413, "El archivo supera 128 MB.")
    async with request.app.state.workbook_reviews.uploads:
        with TemporaryDirectory(prefix="master-xlsx-") as temporary:
            path = Path(temporary) / "workbook.xlsx"
            digest = hashlib.sha256()
            total = 0
            with path.open("wb") as output:
                async for block in request.stream():
                    total += len(block)
                    if total > MAX_MASTER_FILE:
                        raise HTTPException(413, "El archivo supera 128 MB.")
                    digest.update(block)
                    output.write(block)
            return await run_in_threadpool(
                review_upload, request.app, actor_id, code, options, path, digest.hexdigest()
            )


def apply_update(session, request, user, plan):
    shipment = plan.target
    fields = dict(plan.fields)
    source = fields.pop("source_metadata")
    values = shipment_supplier_values(session, fields)
    previous = {name: getattr(shipment, name) for name in values}
    if "reference_raw" in values:
        edit_reference(session, shipment, values.pop("reference_raw"))
    for name, value in values.items():
        setattr(shipment, name, value)
    if "operation_code" in values:
        shipment.transport_mode, shipment.service_category, shipment.direction = (
            operation_classification(shipment.operation_code)
        )
    shipment.source_metadata = source
    if plan.status == "UNCHANGED" and not fields:
        return
    audit_event(
        session,
        request,
        user,
        "SHIPMENT_UPDATED",
        shipment_id=shipment.id,
        rule_version=RULE,
        before=previous,
        after={
            **{name: getattr(shipment, name) for name in previous},
            "excel": {
                name: source["master_import"][name]
                for name in ("filename", "sheet", "row", "sha256")
            },
            "changes": plan.changes,
        },
    )


@router.post("/confirm", status_code=201)
def confirm(data: ConfirmWorkbook, request: Request, session: DB, user: MasterWriter):
    store = request.app.state.workbook_reviews
    review = store.get(data.review_token, user.id)
    owner = master_owner(session, user, review.options.owner_id)
    if layout_code(owner) != review.code:
        raise HTTPException(409, "Cambió el master seleccionado. Vuelve a revisar.")
    try:
        source_key = pending_key(review.source)
        saved_pending = session.scalar(
            lock_rows(
                select(MasterPendingWorkbook)
                .where(
                    MasterPendingWorkbook.owner_id == owner.id,
                    MasterPendingWorkbook.source_key == source_key,
                )
                .options(
                    load_only(MasterPendingWorkbook.row_count, MasterPendingWorkbook.row_version)
                ),
                MasterPendingWorkbook,
            )
        )
        plans = make_plan(
            session,
            owner,
            review.workbook,
            review.options,
            review.source,
            request.app.state.settings.business_units,
            lock=True,
        )
        if signature(plans, saved_pending) != review.expected:
            raise HTTPException(
                409, "El master cambió desde la revisión. Vuelve a comparar el Excel."
            )
        new = [p.insert for p in plans if p.will_insert]
        updates = [p for p in plans if p.will_update]
        with session.no_autoflush:
            for plan in updates:
                apply_update(session, request, user, plan)
        added = add_shipments(session, request, user, owner, new, review.source, rule=RULE)
        latest = workbook_snapshot(plans, review.source, review.workbook)
        summary = review_summary(review.workbook, latest)
        pending_count = summary["saved_with_issues"] + summary["needs_action"]
        if workbook_changed(saved_pending, latest, pending_count):
            if saved_pending is None:
                session.add(
                    MasterPendingWorkbook(
                        owner_id=owner.id,
                        source_key=source_key,
                        snapshot=latest,
                        row_count=pending_count,
                    )
                )
            else:
                saved_pending.snapshot = latest
                saved_pending.row_count = pending_count
        session.commit()
    except (IntegrityError, StaleDataError):
        session.rollback()
        raise HTTPException(
            409, "El master cambió. Vuelve a revisar el Excel antes de aplicar."
        ) from None
    except (DataError, ValueError) as error:
        session.rollback()
        raise HTTPException(
            422,
            str(error)
            if isinstance(error, ValueError)
            else "Uno de los valores supera la capacidad de la base.",
        ) from None
    store.discard(data.review_token)
    return {
        "imported": added,
        "updated": sum(p.status == "UPDATE" for p in plans),
        "unchanged": sum(p.status == "UNCHANGED" for p in plans),
        "pending": pending_count,
        "skipped": 0,
        "sheet": review.workbook.sheet,
        **summary,
    }
