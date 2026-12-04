"""Review and append master registrations without editing existing records."""

import base64
import binascii
import hashlib
import json
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, ValidationError
from sqlalchemy import select
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import load_only

from app.analysts import MASTER_ANALYST_CODES
from app.api import DB, MasterWriter
from app.finance import audit_event
from app.master_excel import (
    AUTOMATIC,
    MAX_RECORDS,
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
from app.master_layouts import LAYOUTS, layout_code, merge_master_data
from app.master_sequences import positive_sequence
from app.models import Shipment, ShipmentIdentifier, User
from app.references import (
    DEPARTMENTS,
    LEGACY_PROCESSES,
    OPERATIONS,
    PROCESSES,
    VERSION,
    next_reference_sequence,
    normalize_reference,
    operation_classification,
    parse_reference,
    reference_number,
    reserve_sequence,
)
from app.schemas import Schema, ShipmentCreate
from app.xlsx import open_workbook

router = APIRouter(prefix="/api/v1/masters/import", tags=["Master import"])
RULE = "MASTER_XLSX_V1"
DIMENSIONS = (
    "company_code",
    "process_code",
    "operation_code",
    "reference_year",
    "business_unit",
    "department_code",
)
MAX_SEC = 2147483646


class MasterImport(Schema):
    owner_id: UUID
    filename: Annotated[str, Field(min_length=1, max_length=255)]
    content_base64: Annotated[str, Field(min_length=1, max_length=14_000_000)]
    sheet: Annotated[str, Field(max_length=100)] | None = None
    default_company: Literal["MXG", "MXT"] | None = None


class ConfirmMasterImport(MasterImport):
    review_token: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]


@dataclass
class Row:
    number: int
    reference: str = ""
    normalized: str = ""
    values: ShipmentCreate | dict | None = None
    preview: dict = field(default_factory=dict)
    problems: list[str] = field(default_factory=list)
    cell_issues: dict[str, str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    source: dict = field(default_factory=dict)
    duplicate: bool = False
    suffix: str | None = None
    movement: int | None = None
    root_key: str | None = None
    parent_id: UUID | None = None

    @property
    def status(self):
        return "DUPLICATE" if self.duplicate else "REVIEW" if self.problems else "READY"

    def public(self):
        return dict(
            row=self.number,
            reference=self.reference,
            business_unit=self.preview.get("business_unit", ""),
            operation_code=self.preview.get("operation_code", ""),
            company=self.preview.get("company_code", ""),
            ship_date=self.preview.get("ship_date"),
            status=self.status,
            issues=self.problems,
            warnings=self.warnings,
        )


def master_owner(session, user, owner_id):
    if user.role != "SUPER_ADMIN" and user.id != owner_id:
        raise HTTPException(403, "Solo puedes importar a tu propio master")
    owner = session.get(User, owner_id)
    if (
        owner is None
        or not owner.is_active
        or owner.analyst_code not in MASTER_ANALYST_CODES.values()
    ):
        raise HTTPException(422, "Selecciona un master operativo activo")
    return owner


def row_from_excel(
    number,
    cells,
    formulas,
    headers: Headers,
    owner,
    units,
    company,
    date1904,
    *,
    allow_cell_errors=False,
    preserve_row=False,
):
    if not preserve_row and not any(
        cells.get(f["column"], "") and str(cells[f["column"]]).strip()
        for name, f in headers.mapping.items()
        if name not in ROW_MARKERS
    ):
        return None
    row = Row(number, source=original_row(cells, formulas, headers))
    fields, master = {}, {}
    for name, f in headers.mapping.items():
        column = f["column"]
        raw = cells.get(column)
        if name in AUTOMATIC:
            continue
        if (
            name == "master.owner"
            and key(raw) in MASTER_ANALYST_CODES
            and key(raw) != layout_code(owner)
        ):
            row.problems.append(f"Owner indica {key(raw)}, pero elegiste {layout_code(owner)}")
        try:
            value = value_from_cell(raw, f, date1904)
            if allow_cell_errors and value and f.get("options") and name.startswith("master."):
                if value.upper() not in {option["value"] for option in f["options"]}:
                    raise ValueError("selecciona una opción de la lista")
        except ValueError as error:
            issue = f"{f['label']}: {error}"
            if allow_cell_errors and name not in {"reference_raw", "company_code", "master.owner"}:
                row.cell_issues[name] = issue
            else:
                row.problems.append(issue)
            continue
        if value is None:
            if column in formulas:
                row.warnings.append(f"{f['label']}: fórmula sin valor guardado")
            continue
        if name.startswith("master."):
            master[name[7:]] = value
        elif f["kind"] == "supplier":
            # Names are retained as in the workbook; the sheet also accepts manual suppliers.
            fields[name.removesuffix("_id") + "_name"] = value
        else:
            fields[name] = value

    row.reference = fields.get("reference_raw", "")
    if not row.reference:
        row.problems.append("Falta la referencia")
        if not preserve_row:
            return row
    row.normalized = normalize_reference(row.reference)
    if not row.normalized or len(row.normalized) > 160:
        if row.reference:
            row.problems.append("Referencia no válida (máximo 160 caracteres normalizados)")
        if not preserve_row:
            return row
        row.normalized = ""

    parsed = None
    try:
        parsed = parse_reference(row.reference)
    except ValueError:
        pass
    if parsed:
        row.suffix, row.movement = parsed.suffix, parsed.movement_number
        if row.movement:
            row.root_key = normalize_reference(parsed.family_base)
        if parsed.analyst_code != owner.analyst_code:
            row.warnings.append("El código de analista de la referencia difiere del master elegido")
    fields["company_code"] = (fields.get("company_code") or company or "").upper()
    if fields["company_code"] not in {"MXG", "MXT"}:
        row.problems.append("Empresa: indica MXG o MXT")
    fields["business_unit"] = (
        fields.get("business_unit") or (parsed.business_unit if parsed else "")
    ).upper()
    if not fields["business_unit"] and not parsed:
        candidates = (
            set(re.findall(r"(?<![A-Z0-9])M\d{2}(?![A-Z0-9])", row.reference.upper()))
            & units.keys()
        )
        if len(candidates) == 1:
            fields["business_unit"] = candidates.pop()
    if fields["business_unit"] not in units:
        row.problems.append("BU: indica un código del catálogo")
    fields["operation_code"] = qualified_operation(
        fields.get("operation_code") or (parsed.operation_code if parsed else "")
    )
    if fields["operation_code"] not in OPERATIONS:
        row.problems.append("Tipo de operación: indica un código válido (p. ej., LI, AI o SI)")
    prefix = re.match(r"^([A-Z]{2})(?=[\d\s\-/])", row.reference.upper())
    fields["process_code"] = (
        fields.get("process_code")
        or (parsed.process_code if parsed else prefix[1] if prefix else "")
    ).upper()
    if fields["process_code"] not in PROCESSES:
        row.problems.append("Proceso: indica RM, AF, FG, CR o FA")
    if parsed and parsed.department_code and not fields.get("department_code"):
        fields["department_code"] = parsed.department_code
    elif fields.get("department_code"):
        fields["department_code"] = fields["department_code"].upper()
    try:
        explicit_year = fields.get("reference_year")
        fields["reference_year"] = (
            reference_year(explicit_year, None)
            if explicit_year
            else parsed.year
            if parsed
            else reference_year(master.get("year"), fields.get("ship_date"))
        )
        if not fields["reference_year"] or not 2000 <= fields["reference_year"] <= 2099:
            raise ValueError("indica un año válido de 2000 a 2099")
    except ValueError as error:
        row.problems.append(f"Año: {error}")
        if preserve_row:
            fields["reference_year"] = None
    if "status" in fields:
        fields["status"] = STATUSES.get(key(fields["status"]), fields["status"])
    if parsed:
        if fields["business_unit"] != parsed.business_unit:
            row.warnings.append("La BU de la columna difiere de la referencia; se usará la columna")
        if fields["operation_code"] != parsed.operation_code:
            row.warnings.append(
                "El tipo de operación de la columna difiere de la referencia; se usará la columna"
            )
    row.preview = {
        name: fields.get(name)
        for name in ("business_unit", "operation_code", "company_code", "ship_date")
    }
    if preserve_row:
        fields.pop("reference_raw", None)
        fields["company_code"] = (
            fields["company_code"] if fields["company_code"] in {"MXG", "MXT"} else ""
        )
        fields["process_code"] = (
            fields["process_code"]
            if fields["process_code"] in PROCESSES | LEGACY_PROCESSES
            else None
        )
        if fields.get("department_code") not in DEPARTMENTS:
            fields["department_code"] = None
        fields["reference_year"] = fields.get("reference_year") or None
        fields["status"] = fields.get("status") or "DRAFT"
        for name in ("operation_code", "business_unit"):
            fields[name] = fields.get(name) or None
        for name in ("ship_date", "eta", "delivery_date"):
            if fields.get(name):
                fields[name] = date.fromisoformat(fields[name])
        # Extra headings can be wider than the operational database columns.
        # The original value is retained in the workbook and in the row's Excel cells.
        for name, value in list(fields.items()):
            width = getattr(Shipment.__table__.c[name].type, "length", None)
            if width and isinstance(value, str) and len(value) > width:
                fields[name] = None
        if sec := headers.mapping.get("master.sec"):
            master["sec"] = cells.get(sec["column"])
        fields["master_data"] = master
        row.values = fields
        row.problems.clear()
        return row
    if row.problems:
        return row
    try:
        fields["master_data"] = merge_master_data(owner, {}, master)
        row.values = ShipmentCreate(**fields)
        if row.cell_issues:
            row.source["unapplied_fields"] = sorted(row.cell_issues)
    except ValidationError as error:
        for item in error.errors(include_input=False):
            name = item["loc"][0]
            label = headers.mapping.get(name, {}).get("label", name)
            row.problems.append(f"{label}: valor no válido")
    except ValueError as error:
        row.problems.append(str(error))
    return row


def chunks(values):
    values = list(values)
    for i in range(0, len(values), 400):
        yield values[i : i + 400]


def existing_keys(session, keys):
    ids = defaultdict(set)
    for batch in chunks(keys):
        for ref, shipment in session.execute(
            select(Shipment.reference_normalized, Shipment.id).where(
                Shipment.reference_normalized.in_(batch)
            )
        ):
            ids[ref].add(shipment)
        for ref, shipment in session.execute(
            select(ShipmentIdentifier.normalized_value, ShipmentIdentifier.shipment_id).where(
                ShipmentIdentifier.kind == "REFERENCE",
                ShipmentIdentifier.normalized_value.in_(batch),
            )
        ):
            ids[ref].add(shipment)
    return ids


def imported_field(row, name):
    return row.get(name) if isinstance(row, dict) else getattr(row, name)


def resolve_references(session, owner, rows, *, allow_repeated=False, parent_updates=None):
    keys = Counter(row.normalized for row in rows if row.normalized)
    roots = {row.root_key for row in rows if row.root_key}
    existing = existing_keys(session, keys.keys() | roots)
    candidates = {}
    for row in rows:
        if not row.normalized:
            continue
        if existing.get(row.normalized):
            row.duplicate = True
            row.problems = [
                "La referencia o un alias histórico ya está registrado; se conserva el registro existente"
            ]
        elif keys[row.normalized] > 1 and (not allow_repeated or row.movement):
            row.duplicate = True
            row.problems = ["La referencia está repetida en esta hoja; deja una sola fila"]
        elif row.status == "READY" and not row.movement and keys[row.normalized] == 1:
            candidates[row.normalized] = row
    root_ids = set().union(*(existing.get(root, set()) for root in roots))
    parents, occupied = {}, set()
    for batch in chunks(root_ids):
        parents.update(
            (s.id, s)
            for s in session.scalars(
                select(Shipment)
                .options(
                    load_only(
                        Shipment.owner_id,
                        Shipment.parent_shipment_id,
                        Shipment.status,
                        *(getattr(Shipment, name) for name in DIMENSIONS),
                    )
                )
                .where(Shipment.id.in_(batch), Shipment.owner_id == owner.id)
            )
        )
        occupied.update(
            tuple(item)
            for item in session.execute(
                select(Shipment.parent_shipment_id, Shipment.movement_number).where(
                    Shipment.parent_shipment_id.in_(batch)
                )
            )
        )
    slots = defaultdict(list)
    for row in rows:
        if row.status != "READY" or not row.root_key:
            continue
        parent = None
        matches = existing.get(row.root_key, set())
        if len(matches) == 1 and not (allow_repeated and keys[row.root_key]):
            candidate = parents.get(next(iter(matches)))
            if candidate is not None and not candidate.parent_shipment_id:
                parent = candidate
                row.parent_id = parent.id
        elif not matches and row.root_key in candidates:
            parent = candidates[row.root_key].values
        changes = parent_updates.get(row.parent_id, {}) if parent_updates else {}
        if (
            parent is None
            or not imported_field(row.values, "company_code")
            or changes.get("status", imported_field(parent, "status")) == "CANCELLED"
            or "reference_raw" in changes
            or any(
                changes.get(name, imported_field(parent, name)) != imported_field(row.values, name)
                for name in DIMENSIONS
            )
        ):
            row.problems.append(
                "El movimiento requiere una referencia principal activa en el mismo master y con la misma clasificación"
            )
        elif (row.parent_id, row.movement) in occupied:
            row.duplicate = True
            row.problems.append("Ese número de movimiento ya existe para la referencia principal")
        else:
            slots[(row.parent_id or row.root_key, row.movement)].append(row)
    for duplicates in slots.values():
        if len(duplicates) > 1:
            for row in duplicates:
                row.duplicate = True
                row.problems.append("El número de movimiento está repetido en esta hoja")


def build_plan(data, session, user, request):
    owner = master_owner(session, user, data.owner_id)
    code = layout_code(owner)
    if code not in MASTER_ANALYST_CODES:
        raise HTTPException(422, "El master seleccionado no tiene un diseño operativo")
    layout = LAYOUTS[code]
    units = request.app.state.settings.business_units
    if not data.filename.lower().endswith(".xlsx"):
        raise HTTPException(422, "Selecciona un archivo .xlsx")
    try:
        content = base64.b64decode(data.content_base64, validate=True)
        digest = hashlib.sha256(content).hexdigest()
        with open_workbook(content) as book:
            choices = {}
            for sheet_name in book.sheets:
                if key(sheet_name) in MASTER_ANALYST_CODES and key(sheet_name) != code:
                    continue
                headers = inspect_sheet(book.rows(sheet_name), layout)
                if headers:
                    choices[sheet_name] = headers
            if not choices:
                raise ValueError(
                    "No se encontró una hoja con Referencia y encabezados reconocidos para este master"
                )
            sheet = data.sheet or (next(iter(choices)) if len(choices) == 1 else None)
            if sheet is None:
                return (
                    owner,
                    [],
                    {"sheets": list(choices), "sheet": None, "rows": [], "review_token": None},
                )
            if sheet not in choices:
                raise ValueError("La hoja seleccionada no corresponde a este master")
            headers = choices[sheet]
            if headers.ambiguous:
                raise ValueError(
                    "Encabezados repetidos o ambiguos: " + ", ".join(headers.ambiguous[:8])
                )
            rows = []
            for number, cells, formulas in book.rows(sheet):
                if number <= headers.row:
                    continue
                row = row_from_excel(
                    number,
                    cells,
                    formulas,
                    headers,
                    owner,
                    units,
                    data.default_company,
                    book.date1904,
                )
                if row is not None:
                    rows.append(row)
                if len(rows) > MAX_RECORDS:
                    raise ValueError(
                        "Importa hasta 10,000 registros por hoja; divide este master en archivos más pequeños"
                    )
    except (ValueError, binascii.Error) as error:
        raise HTTPException(422, str(error)) from None
    if not rows:
        raise HTTPException(422, "La hoja no contiene registros")
    resolve_references(session, owner, rows)
    statuses = Counter(row.status for row in rows)
    token = hashlib.sha256(
        json.dumps(
            [
                RULE,
                digest,
                str(owner.id),
                sheet,
                data.default_company,
                [(row.number, row.normalized, row.status, str(row.parent_id)) for row in rows],
            ],
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    return (
        owner,
        rows,
        {
            "sheets": list(choices),
            "sheet": sheet,
            "header_row": headers.row,
            "columns": [
                {"column": f["column"], "source": f["header"], "target": f["label"]}
                for name, f in headers.mapping.items()
                if name not in AUTOMATIC
            ],
            "ignored_columns": headers.ignored,
            "counts": {name: statuses[name] for name in ("READY", "DUPLICATE", "REVIEW")},
            "review_token": token,
            "rows": [r.public() for r in rows],
            "sha256": digest,
        },
    )


def add_shipments(session, request, user, owner, ready, source, *, rule=RULE):
    """Create reviewed rows and their audit entries in the caller's transaction."""
    if not ready:
        return 0
    imported = []
    first = next_reference_sequence(session, owner)
    last = first + len(ready) - 1
    if last > MAX_SEC:
        raise ValueError("Se agotó el rango numérico de SEC de este master")
    reserve_sequence(
        session,
        owner,
        max(
            (
                last,
                *(
                    positive_sequence(imported_field(r.values, "master_data").get("sec"))
                    for r in ready
                ),
                *(
                    n[1]
                    for r in ready
                    if (n := reference_number(r.reference))
                    and n[0] == owner.analyst_code
                    and n[1] <= MAX_SEC
                ),
            )
        ),
    )
    ids = [uuid4() for _ in ready]
    canonical = {}
    occupied = existing_keys(session, {item.normalized for item in ready if item.normalized})
    for item, shipment_id in zip(ready, ids, strict=True):
        if item.normalized and item.normalized not in occupied:
            canonical.setdefault(item.normalized, shipment_id)
    for sequence, (item, shipment_id) in enumerate(zip(ready, ids, strict=True), first):
        values = (
            dict(item.values)
            if isinstance(item.values, dict)
            else item.values.model_dump(exclude={"owner_id", "parent_shipment_id", "reference_raw"})
        )
        values["master_data"] = {"sec": str(sequence), **values["master_data"]}
        mode, service, direction = operation_classification(values["operation_code"])
        is_primary = shipment_id == canonical.get(item.normalized)
        parent_id = item.parent_id or canonical.get(item.root_key)
        row = Shipment(
            id=shipment_id,
            owner_id=owner.id,
            parent_shipment_id=parent_id,
            movement_number=item.movement if parent_id else None,
            reference_raw=item.reference or None,
            reference_normalized=item.normalized if is_primary else None,
            normalization_version=VERSION if is_primary else None,
            reference_sequence=sequence,
            transport_mode=mode,
            service_category=service,
            direction=direction,
            damaged_material=item.suffix == "DMR" if item.suffix else None,
            expedited_status=(
                "PENDING"
                if item.suffix == "PFA"
                else "APPROVED"
                if (item.suffix or "").startswith("CS")
                else "NONE"
            ),
            pfa_approval_code=item.suffix if (item.suffix or "").startswith("CS") else None,
            source_metadata={
                "master_import": {
                    **source,
                    "row": item.number,
                    **item.source,
                }
            },
            **values,
        )
        imported.append(row)
    # Persist the roots first. Children can precede their root in the workbook.
    session.add_all(r for r in imported if r.parent_shipment_id is None)
    session.flush()
    session.add_all(r for r in imported if r.parent_shipment_id is not None)
    session.flush()
    for item, row in zip(ready, imported, strict=True):
        if item.normalized:
            session.add(
                ShipmentIdentifier(
                    shipment_id=row.id,
                    kind="REFERENCE",
                    raw_value=row.reference_raw,
                    normalized_value=item.normalized,
                    normalization_version=VERSION,
                )
            )
        audit_event(
            session,
            request,
            user,
            "SHIPMENT_CREATED",
            shipment_id=row.id,
            rule_version=rule,
            after={
                "reference_raw": row.reference_raw,
                "company_code": row.company_code,
                "operation_code": row.operation_code,
                "business_unit": row.business_unit,
                "master_data": row.master_data,
                "source_metadata": {"master_import": {**source, "row": item.number}},
            },
        )
    return len(imported)


@router.post("/preview")
def preview(data: MasterImport, session: DB, user: MasterWriter, request: Request):
    return build_plan(data, session, user, request)[2]


@router.post("/confirm", status_code=201)
def confirm(data: ConfirmMasterImport, session: DB, user: MasterWriter, request: Request):
    owner, rows, review = build_plan(data, session, user, request)
    if review["review_token"] != data.review_token:
        raise HTTPException(
            409, "Cambió el archivo o el estado de las referencias. Actualiza la revisión."
        )
    ready = [row for row in rows if row.status == "READY"]
    if not ready:
        raise HTTPException(422, "No hay registros nuevos listos para guardar")
    source = {
        "filename": data.filename.replace("\\", "/").rsplit("/", 1)[-1],
        "sheet": review["sheet"],
        "sha256": review["sha256"],
    }
    try:
        imported = add_shipments(session, request, user, owner, ready, source)
        session.commit()
    except IntegrityError:
        session.rollback()
        raise HTTPException(
            409,
            "Cambió una referencia o un movimiento. Actualiza la revisión; no se guardó el lote.",
        ) from None
    except (ValueError, DataError) as error:
        session.rollback()
        reason = (
            str(error)
            if isinstance(error, ValueError)
            else "Uno de los valores supera la capacidad de la base"
        )
        raise HTTPException(422, reason) from None
    return {
        "imported": imported,
        "skipped": len(rows) - imported,
        "sheet": review["sheet"],
    }
