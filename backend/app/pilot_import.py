"""Append original Excel masters to the local pilot with a reviewed transaction."""

from __future__ import annotations

import argparse
import re
from collections import Counter, defaultdict
from contextlib import closing
from dataclasses import dataclass
from datetime import date
from hashlib import file_digest
from pathlib import Path
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.engine import URL
from sqlalchemy.exc import SQLAlchemyError

from app.catalogs import COMPANY_CODES
from app.config import Settings
from app.db import build_engine, build_session_factory
from app.local_schema import LOCAL_MASTERS, initialize_local
from app.master_excel import (
    ERROR_VALUES,
    MAX_RECORDS,
    STATUSES,
    inspect_sheet,
    key,
    original_row,
    qualified_operation,
    reference_year,
    value_from_cell,
)
from app.master_import import DIMENSIONS, MAX_SEC, chunks, existing_keys
from app.master_layouts import LAYOUTS
from app.models import ReconciliationLog, Shipment, ShipmentIdentifier, User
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
from app.xlsx import open_workbook

RULE = "PILOT_MASTER_XLSX_V1"
OWNERS = {name: uid for uid, name, _ in LOCAL_MASTERS}
REFERENCE_OPERATION = re.compile(r"(V1I|V1E|" + "|".join(OPERATIONS) + r")(\d{2})(?=[./,\-]|$)")
REFERENCE_BU = re.compile(r"(?<![A-Z0-9])M\d{2}(?!\d)")
DATE_FIELDS = {"ship_date", "eta", "delivery_date"}


@dataclass
class Record:
    normalized: str
    values: dict
    root: str | None
    movement: int | None


def choose_option(title, options):
    print(title)
    for index, option in enumerate(options, 1):
        print(f"  {index}. {option}")
    while answer := input("Número (Enter para volver): ").strip():
        if answer.isdecimal() and 1 <= int(answer) <= len(options):
            return options[int(answer) - 1]
        print("Selecciona un número de la lista.")
    return None


def inferred_master(filename):
    hits = set(key(Path(filename).stem).split()) & OWNERS.keys()
    return next(iter(hits)) if len(hits) == 1 else None


def select_sheet(book, layout, selected):
    if selected and selected not in book.sheets:
        raise ValueError("La hoja indicada no está en el Excel.")
    names = (
        [selected]
        if selected
        else sorted(book.sheets, key=lambda name: key(name) != "MASTER TEMPLATE")
    )
    choices = {}
    for name in names:
        with closing(book.rows(name)) as rows:
            headers = inspect_sheet(rows, layout)
        if headers:
            if key(name) == "MASTER TEMPLATE":
                return name, headers
            choices[name] = headers
    if not choices:
        raise ValueError("No se encontró una hoja con Referencia y columnas del master.")
    name = (
        next(iter(choices)) if len(choices) == 1 else choose_option("Elige la hoja.", list(choices))
    )
    return (name, choices[name]) if name else (None, None)


def convert_row(cells, reference, headers, date1904):
    fields, master = {}, {}
    for name, field in headers.mapping.items():
        try:
            value = value_from_cell(cells.get(field["column"]), field, date1904)
        except ValueError:
            # The original text remains available even when a typed field cannot use it.
            continue
        if value is None:
            continue
        if name.startswith("master."):
            master[name[7:]] = value
        elif field["kind"] == "supplier":
            fields[name.removesuffix("_id") + "_name"] = value
        else:
            fields[name] = date.fromisoformat(value) if name in DATE_FIELDS else value
    try:
        parsed = parse_reference(reference)
    except ValueError:
        parsed = None
    op_match = REFERENCE_OPERATION.search(reference.upper())
    op = fields.pop("operation_code", "")
    if not op:
        op = parsed.operation_code if parsed else op_match[1] if op_match else ""
        op = {"V1I": "VI", "V1E": "VE"}.get(op, op)
    op = qualified_operation(op)
    mode, service, direction = operation_classification(op)
    process = str(fields.pop("process_code", "") or reference[:2]).upper()
    department = str(fields.pop("department_code", "") or "").upper()
    year_text = fields.pop("reference_year", None) or master.get("year")
    try:
        year = reference_year(
            year_text, fields.get("ship_date").isoformat() if fields.get("ship_date") else None
        )
    except ValueError:
        year = None
    if parsed:
        year = parsed.year
        department = parsed.department_code or department
    elif (not year or not 2000 <= year <= 2099) and op_match:
        year = 2000 + int(op_match[2])
    company = fields.pop("company_code", "").upper()
    unit = (fields.pop("business_unit", "") or "").upper()
    if not unit and parsed:
        unit = parsed.business_unit
    elif not unit:
        candidates = set(REFERENCE_BU.findall(reference.upper()))
        unit = candidates.pop() if len(candidates) == 1 else ""
    status = fields.pop("status", "") or "DRAFT"
    state = key(status)
    status = STATUSES.get(
        state, {"CANCELADA": "CANCELLED", "ENTREGADA": "DELIVERED"}.get(state, status)
    )
    suffix = (parsed.suffix or "") if parsed else ""
    fields.update(
        company_code=company if company in COMPANY_CODES else "",
        reference_raw=reference,
        process_code=process if process in (PROCESSES | LEGACY_PROCESSES) else None,
        operation_code=op or None,
        reference_year=year if year and 2000 <= year <= 2099 else None,
        department_code=department if department in DEPARTMENTS else None,
        business_unit=unit or None,
        status=status,
        legacy_sec=(master.pop("sec", None) or "")[:40] or None,
        transport_mode=mode,
        service_category=service,
        direction=master.get("io") if master.get("io") in {"I", "O"} else direction,
        damaged_material=True if suffix == "DMR" else None,
        expedited_status="APPROVED"
        if suffix.startswith("CS")
        else "PENDING"
        if suffix == "PFA"
        else "NONE",
        pfa_approval_code=suffix if suffix.startswith("CS") else None,
        master_data=master,
    )
    return fields, parsed


def read_master(path, code, selected=None):
    if path.suffix.lower() != ".xlsx":
        raise ValueError("Selecciona un archivo .xlsx.")
    fingerprint = path.stat()
    print(f"Revisando {path.name} para {code}…", flush=True)
    records, invalid_rows = [], []
    with open_workbook(path) as book:
        sheet, headers = select_sheet(book, LAYOUTS[code], selected)
        if sheet is None:
            return records, invalid_rows
        if headers.ambiguous:
            raise ValueError(
                "Aclara los encabezados repetidos: " + ", ".join(headers.ambiguous[:8])
            )
        with path.open("rb") as handle:
            digest = file_digest(handle, "sha256").hexdigest()
        column = headers.mapping["reference_raw"]["column"]
        for number, cells, formulas in book.rows(sheet, reference_column=column):
            if number <= headers.row:
                continue
            reference = (cells.get(column) or "").strip()
            if not reference:
                continue
            normalized = normalize_reference(reference)
            if (
                reference in ERROR_VALUES
                or not normalized
                or max(len(reference), len(normalized)) > 160
            ):
                invalid_rows.append(number)
            else:
                values, parsed = convert_row(cells, reference, headers, book.date1904)
                values.update(
                    owner_id=OWNERS[code],
                    source_metadata={
                        "master_import": {
                            "filename": path.name,
                            "sheet": sheet,
                            "row": number,
                            "sha256": digest,
                            **original_row(cells, formulas, headers),
                        }
                    },
                )
                movement = parsed.movement_number if parsed else None
                root = normalize_reference(parsed.family_base) if movement else None
                records.append(Record(normalized, values, root, movement))
            if len(records) + len(invalid_rows) > MAX_RECORDS:
                raise ValueError("Importa hasta 10,000 filas con referencia por hoja.")
    after = path.stat()
    if (after.st_size, after.st_mtime_ns) != (fingerprint.st_size, fingerprint.st_mtime_ns):
        raise ValueError(
            "El Excel cambió durante la lectura. Cierra el archivo y vuelve a importar."
        )
    return records, invalid_rows


def attach_movements(session, pending):
    roots = {item.root for item, _ in pending if item.root}
    known = existing_keys(session, roots)
    parents = defaultdict(list)
    for normalized, ids in known.items():
        parents[normalized].extend(session.get(Shipment, uid) for uid in ids)
    for item, shipment in pending:
        if not item.movement and item.normalized in roots:
            parents[item.normalized].append(shipment)
    slots = defaultdict(list)
    for item, shipment in pending:
        if not item.root:
            continue
        eligible = [
            candidate
            for candidate in parents[item.root]
            if candidate is not None
            and candidate.owner_id == shipment.owner_id
            and candidate.status != "CANCELLED"
            and not candidate.parent_shipment_id
            and shipment.company_code
            and all(getattr(candidate, field) == getattr(shipment, field) for field in DIMENSIONS)
        ]
        if len(eligible) == 1:
            slots[(eligible[0].id, item.movement)].append(shipment)
    occupied = set()
    for ids in chunks({parent for parent, _ in slots}):
        occupied.update(
            (parent, number)
            for parent, number in session.execute(
                select(Shipment.parent_shipment_id, Shipment.movement_number).where(
                    Shipment.parent_shipment_id.in_(ids)
                )
            )
        )
    links = 0
    for slot, shipments in slots.items():
        if len(shipments) == 1 and slot not in occupied:
            shipments[0].parent_shipment_id, shipments[0].movement_number = slot
            links += 1
    return sum(bool(item.movement) for item, _ in pending) - links


def append_records(session, records, expected_existing):
    keys = {item.normalized for item in records}
    existing = set(existing_keys(session, keys))
    if existing != expected_existing:
        raise ValueError("Cambió el master desde la revisión. Vuelve a importar para comprobarlo.")
    groups = defaultdict(list)
    for item in records:
        if item.normalized not in existing:
            groups[item.normalized].append(item)
    canonical = {
        key: max(group, key=lambda item: bool(item.values["company_code"]))
        for key, group in groups.items()
    }
    by_owner = defaultdict(list)
    for item in records:
        if item.normalized in groups:
            by_owner[item.values["owner_id"]].append(item)
    pending = []
    for owner_id, items in sorted(by_owner.items()):
        owner = session.get(User, owner_id)
        if owner is None or not owner.is_active:
            raise ValueError("El responsable seleccionado no existe en este piloto.")
        first = next_reference_sequence(session, owner)
        last = first + len(items) - 1
        if last > MAX_SEC:
            raise ValueError("Se agotó el rango de SEC en este master.")
        reserved = [
            n[1]
            for item in items
            if (n := reference_number(item.values["reference_raw"]))
            and n[0] == owner.analyst_code
            and n[1] <= MAX_SEC
        ]
        reserve_sequence(session, owner, max([last, *reserved]))
        for sec, item in enumerate(items, first):
            is_main = item is canonical[item.normalized]
            shipment = Shipment(
                id=uuid4(),
                reference_normalized=item.normalized if is_main else None,
                normalization_version=VERSION if is_main else None,
                reference_sequence=sec,
                **item.values,
            )
            pending.append((item, shipment))
    unlinked = attach_movements(session, pending)
    session.add_all(shipment for _, shipment in pending if shipment.parent_shipment_id is None)
    session.flush()
    session.add_all(shipment for _, shipment in pending if shipment.parent_shipment_id is not None)
    session.flush()
    for item, shipment in pending:
        session.add(
            ShipmentIdentifier(
                shipment_id=shipment.id,
                kind="REFERENCE",
                raw_value=shipment.reference_raw,
                normalized_value=item.normalized,
                normalization_version=VERSION,
            )
        )
        source = shipment.source_metadata["master_import"]
        session.add(
            ReconciliationLog(
                shipment_id=shipment.id,
                service_actor="Importación de masters del piloto",
                event_type="SHIPMENT_CREATED",
                rule_version=RULE,
                evidence={name: source[name] for name in ("filename", "sheet", "row", "sha256")},
                after_values={
                    "reference_raw": shipment.reference_raw,
                    "company_code": shipment.company_code,
                    "operation_code": shipment.operation_code,
                    "business_unit": shipment.business_unit,
                },
            )
        )
    return len(pending), unlinked


def select_files():
    try:
        import tkinter as tk
        from tkinter.filedialog import askopenfilenames
    except ImportError:
        tk = None
    if tk is not None:
        try:
            window = tk.Tk()
            try:
                window.withdraw()
                window.attributes("-topmost", True)
                paths = askopenfilenames(
                    title="Selecciona uno o varios masters de Excel",
                    filetypes=[("Masters de Excel", "*.xlsx")],
                    parent=window,
                )
                return list(map(Path, paths))
            finally:
                window.destroy()
        except (OSError, tk.TclError):
            pass
    path = input("Pega la ruta del Excel (Enter para volver): ").strip().strip('"')
    return [Path(path)] if path else []


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--archivo", type=Path, action="append")
    parser.add_argument("--master", choices=OWNERS)
    parser.add_argument("--hoja")
    args = parser.parse_args(argv)
    try:
        paths = list(
            dict.fromkeys(path.resolve(strict=True) for path in (args.archivo or select_files()))
        )
        if not paths:
            return 0
        if len(paths) > 1 and (args.master or args.hoja):
            raise ValueError("--master y --hoja se usan al seleccionar un solo archivo.")
        records = []
        for path in paths:
            code = (
                args.master
                or inferred_master(path.name)
                or choose_option(f"Elige el master de destino para {path.name}.", list(OWNERS))
            )
            if code is None:
                return 0
            rows, invalid = read_master(path, code, args.hoja)
            if invalid:
                print(
                    f"  {len(invalid)} referencias inválidas fuera de la carga. Primeras filas: {invalid[:8]}"
                )
            print(f"  {len(rows):,} filas con referencia legible.")
            records.extend(rows)
        if not records:
            print("No se encontraron filas con referencia para importar.")
            return 0
        url = URL.create("sqlite+pysqlite", database=str(args.database.resolve(strict=True)))
        settings = Settings(
            _env_file=None,
            app_env="development",
            auth_mode="development",
            database_url=url.render_as_string(hide_password=False),
        )
        engine = build_engine(settings)
        try:
            sessions = build_session_factory(engine)
            initialize_local(engine, sessions)
            with sessions() as session:
                existing = set(existing_keys(session, {item.normalized for item in records}))
            new = [item for item in records if item.normalized not in existing]
            counts = Counter(item.values["owner_id"] for item in new)
            print(
                f"\nSe omiten {len(records) - len(new):,} filas porque su referencia o alias ya existe."
            )
            if not new:
                print("El piloto ya contiene las referencias de los Excel seleccionados.")
                return 0
            for name, owner_id in OWNERS.items():
                if counts[owner_id]:
                    print(f"  {name}: {counts[owner_id]:,} filas para agregar")
            unique = len({item.normalized for item in new})
            print(
                f"Total: {len(new):,} filas para {unique:,} referencias nuevas. Se conservan sus columnas de origen."
            )
            if input("Escribe IMPORTAR para guardar el lote: ").strip().upper() != "IMPORTAR":
                print("Importación cancelada.")
                return 0
            with sessions.begin() as session:
                added, unlinked = append_records(session, records, existing)
            print(f"Se agregaron {added:,} filas al piloto.")
            if unlinked:
                print(f"{unlinked:,} movimientos quedaron como filas independientes para revisión.")
            print("Abre el piloto o pulsa Actualizar en el master para ver las filas.")
            return 0
        finally:
            engine.dispose()
    except (ValueError, OSError, EOFError) as error:
        print(f"ERROR: {error}")
    except SQLAlchemyError:
        print("ERROR: no se confirmó la carga. Revisa el piloto antes de volver a importar.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
