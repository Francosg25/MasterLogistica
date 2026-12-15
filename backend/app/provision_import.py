"""Preview and register one month of provisions from an Excel workbook."""

import base64
import hashlib
import io
import json
import re
import unicodedata
from collections import defaultdict
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Annotated, Literal
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import Field, ValidationError
from sqlalchemy import select, true

from app.api import DB
from app.finance import (
    FinanceWriter,
    commit,
    ensure_period,
    financial_json,
    lock_shipments,
    month_check,
    register_provisions,
)
from app.invoice_excel import MAX_ROWS, invoice_date, normalized
from app.master_import import chunks
from app.models import (
    AccountingPeriod,
    Provision,
    ReconciliationLog,
    Shipment,
    ShipmentIdentifier,
    Supplier,
)
from app.references import normalize_reference
from app.schemas import ProvisionCreate, Schema
from app.xlsx import NS, open_workbook

router = APIRouter(prefix="/api/v1/finance/provisions/import", tags=["Finance"])
HEADERS = {
    "reference": ("Referencia", "Reference"),
    "supplier": ("Proveedor", "Supplier"),
    "concept": ("Concepto", "Tipo", "Type", "Charge code"),
    "date": ("Fecha de provisión", "Fecha", "Provision date"),
    "currency": ("Moneda", "Currency"),
    "amount": ("Importe", "Amount"),
    "extras": ("Cargos extra", "Extra charges"),
    "company": ("Empresa", "Compañía", "Company", "MXT/MXG"),
    "line": ("Línea", "Line", "Line no"),
}
REQUIRED = ("reference", "supplier", "concept", "date", "currency", "amount")
CONCEPTS = {"FLETE": "FREIGHT", "ADUANA": "BROKER", "ALMACENAJE": "STORAGE"}
MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
MONTH_NAMES = (
    ("ENE", "ENERO", "JAN"),
    ("FEB", "FEBRERO"),
    ("MAR", "MARZO"),
    ("ABR", "ABRIL", "APR"),
    ("MAY", "MAYO"),
    ("JUN", "JUNIO"),
    ("JUL", "JULIO"),
    ("AGO", "AGOSTO", "AUG"),
    ("SEP", "SEPTIEMBRE"),
    ("OCT", "OCTUBRE"),
    ("NOV", "NOVIEMBRE"),
    ("DIC", "DICIEMBRE", "DEC"),
)
MONTH_NUMBER = {name: i for i, names in enumerate(MONTH_NAMES, 1) for name in names}
ChargeCode = Literal["FREIGHT", "BROKER", "STORAGE"]


class ImportSelection(Schema):
    filename: Annotated[str, Field(min_length=1, max_length=255)]
    content_base64: Annotated[str, Field(min_length=1, max_length=14_000_000)]
    period_month: date
    monthly_date: date | None = None
    monthly_currency: Literal["USD", "MXN"] | None = None
    monthly_concepts: dict[int, ChargeCode] = Field(default_factory=dict, max_length=MAX_ROWS)


class ImportConfirmation(ImportSelection):
    preview_token: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
    ready_only: bool = False


def header_key(value):
    return "".join(
        c for c in unicodedata.normalize("NFD", normalized(value)) if not unicodedata.combining(c)
    )


def named_period(value):
    match = re.fullmatch(r"PROVISION(?:ES)?[ -]+([A-Z]+)[ -]+(?:DE )?(\d{4})", header_key(value))
    if match and (month := MONTH_NUMBER.get(match[1])) and 1990 <= int(match[2]) <= 2100:
        return date(int(match[2]), month, 1)
    return None


def monthly_number(value):
    if not value:
        return Decimal(0)
    try:
        amount = Decimal(value)
        return amount if amount.is_finite() else None
    except InvalidOperation:
        return None


def read_monthly_rows(book, sheet, data):
    if data.monthly_date and data.monthly_date.replace(day=1) != data.period_month:
        raise ValueError("La fecha de registro debe pertenecer al mes seleccionado")
    source = book.rows(sheet)
    _, headers, _ = next((row for row in source if any(row[1].values())), (0, {}, {}))
    mapped = defaultdict(list)
    periods = defaultdict(list)
    for col, label in headers.items():
        mapped[header_key(label)].append(col)
        if period := named_period(label):
            periods[period].append(col)

    def column(header):
        if len(mapped[header]) != 1:
            raise ValueError(f"La hoja mensual debe tener una columna {header}")
        return mapped[header][0]

    ref = column("REFERENCIA")
    company = column("MXG MXT")
    supplier = column("CARRIER / BROKER")
    account = column("ACCOUNT")
    status = column("STATUS")
    if len(periods[data.period_month]) != 1:
        raise ValueError(
            "La hoja debe tener una sola columna de provisión para el mes seleccionado"
        )
    [amount_col] = periods[data.period_month]
    prior = [
        col for period, columns in periods.items() if period < data.period_month for col in columns
    ]
    groups, rows, seen = {}, [], set()
    carried, excluded, identified, repeated = 0, 0, 0, 0
    section_concept = ""
    for number, cells, formulas in source:
        reference = (cells.get(ref) or "").strip()
        state = header_key(cells.get(status))
        raw_amount = (cells.get(amount_col) or "").strip()
        if state == "STATUS" and named_period(raw_amount) == data.period_month:
            section_concept = "STORAGE" if header_key(reference) == "REFERENCIA/STORAGE" else ""
            continue
        if not reference and state != "ABIERTO":
            continue
        amount = monthly_number(raw_amount)
        if amount == 0 and (raw_amount or amount_col not in formulas):
            continue
        if state in {"CANCELADO", "CANCELADA", "RECLA"} or (amount is not None and amount < 0):
            excluded += 1
            continue
        if any(monthly_number(cells.get(col)) != 0 for col in prior):
            carried += 1
            continue

        provider = (cells.get(supplier) or "").strip()
        account_code = (cells.get(account) or "").strip()
        reason = ""
        if state != "ABIERTO":
            reason = "Revisa el estado de esta fila en el Excel"
        elif amount_col in formulas or amount is None:
            reason = "Revisa el importe del mes. Una provisión nueva debe tener un importe directo"
        elif not reference:
            reason = "Falta la referencia"
        elif not provider:
            reason = "Falta el proveedor"
        entity = normalized(cells.get(company))
        if not reason and entity not in {"MXG", "MXT"}:
            reason = "Indica MXG o MXT en la columna de empresa"
        if len(rows) + repeated >= MAX_ROWS:
            raise ValueError("La hoja supera 20,000 provisiones")
        if not reason:
            fingerprint = hashlib.sha256(
                json.dumps(
                    [section_concept, {col: value for col, value in cells.items() if value}],
                    sort_keys=True,
                ).encode()
            ).digest()
            if fingerprint in seen:
                repeated += 1
                continue
            seen.add(fingerprint)
        concept = section_concept
        if not reason and concept:
            identified += 1
        elif not reason:
            key = (normalized(provider), account_code)
            group = groups.get(key)
            if group is None:
                group = groups[key] = dict(
                    id=len(groups) + 1, supplier=provider, account=account_code, count=0
                )
            group["count"] += 1
            concept = data.monthly_concepts.get(group["id"], "")
        rows.append(
            dict(
                row=number,
                reference=reference,
                supplier=provider,
                company=entity,
                amount=raw_amount,
                date=data.monthly_date.isoformat() if data.monthly_date else "",
                currency=data.monthly_currency or "",
                concept=concept,
                reason=reason,
                account=account_code,
            )
        )
    return rows, dict(
        column=headers[amount_col],
        carried=carried,
        excluded=excluded,
        identified=identified,
        repeated=repeated,
        groups=list(groups.values()),
    )


def read_selection(data):
    month_check(data.period_month)
    if not data.filename.lower().endswith(".xlsx"):
        raise HTTPException(422, "Selecciona un archivo .xlsx")
    try:
        content = base64.b64decode(data.content_base64, validate=True)
        with open_workbook(content) as book:
            digest = hashlib.sha256(content).hexdigest()
            aliases = {header_key(name): key for key, names in HEADERS.items() for name in names}
            sheet = next((name for name in book.sheets if header_key(name) == "PROVISIONES"), None)
            if sheet is None and len(book.sheets) == 1:
                [only_sheet] = book.sheets
                if named_period(only_sheet):
                    with_rows = book.rows(only_sheet)
                    try:
                        headers = next(
                            (cells for _, cells, _ in with_rows if any(cells.values())), {}
                        )
                    finally:
                        with_rows.close()
                    if set(REQUIRED) <= {
                        aliases.get(header_key(label)) for label in headers.values()
                    }:
                        sheet = only_sheet
            if sheet is None:
                monthly = {name: month for name in book.sheets if (month := named_period(name))}
                matches = [name for name, month in monthly.items() if month == data.period_month]
                if len(matches) == 1:
                    [sheet] = matches
                    rows, options = read_monthly_rows(book, sheet, data)
                    return sheet, digest, book.date1904, rows, options
                if monthly:
                    if matches:
                        raise ValueError("Hay varias hojas de provisiones para el mes seleccionado")
                    raise ValueError("Selecciona el mes de la hoja: " + ", ".join(monthly))
            if sheet is None and len(book.sheets) == 1:
                sheet = next(iter(book.sheets))
            if sheet is None:
                raise ValueError("Nombra Provisiones a la hoja que deseas importar")
            columns, rows = {}, []
            for number, cells, _ in book.rows(sheet):
                values = {col: str(value or "").strip() for col, value in cells.items()}
                if not columns:
                    if not any(values.values()):
                        continue
                    for col, value in values.items():
                        if key := aliases.get(header_key(value)):
                            if key in columns:
                                raise ValueError("Columna repetida: " + HEADERS[key][0])
                            columns[key] = col
                    missing = [HEADERS[key][0] for key in REQUIRED if key not in columns]
                    if missing:
                        raise ValueError("Faltan columnas: " + ", ".join(missing))
                    continue
                row = {key: values.get(col, "") for key, col in columns.items()}
                if any(row.values()):
                    rows.append({"row": number, **row})
                    if len(rows) > MAX_ROWS:
                        raise ValueError("La hoja supera 20,000 provisiones")
            if not rows:
                raise ValueError("La hoja no contiene provisiones")
            return sheet, digest, book.date1904, rows, None
    except (ValueError, OverflowError) as error:
        raise HTTPException(422, str(error)) from None


def shipment_index(session, refs):
    shipments = defaultdict(dict)
    for keys in chunks(sorted(refs)):
        for shipment in session.scalars(
            select(Shipment)
            .where(Shipment.reference_normalized.in_(keys))
            .execution_options(populate_existing=True)
        ):
            shipments[shipment.reference_normalized][shipment.id] = shipment
        for key, shipment in session.execute(
            select(ShipmentIdentifier.normalized_value, Shipment)
            .join(Shipment)
            .where(
                ShipmentIdentifier.kind == "REFERENCE",
                ShipmentIdentifier.normalized_value.in_(keys),
            )
            .execution_options(populate_existing=True)
        ):
            shipments[key][shipment.id] = shipment
    return shipments


def import_amount(value, column, *, round_amount=False):
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d+)?", value):
        value = value.replace(",", "")
    try:
        result = Decimal(value)
        if (
            result.is_finite()
            and 0 <= result < Decimal("100000000000000")
            and (round_amount or result == result.quantize(Decimal("0.0001")))
        ):
            return result.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    except InvalidOperation:
        pass
    raise ValueError(f"{column} debe ser un número no negativo de hasta cuatro decimales")


def resolve_rows(session, source_rows, month, date1904, *, lock=False, monthly=False):
    refs = {normalize_reference(row["reference"]) for row in source_rows if row["reference"]}
    shipments = shipment_index(session, refs)
    if lock:
        ids = {sid for matches in shipments.values() for sid in matches}
        lock_shipments(session, ids)
        shipments = shipment_index(session, refs)
        if any(not matches.keys() <= ids for matches in shipments.values()):
            raise HTTPException(409, "Las referencias cambiaron. Genera una nueva vista previa.")
    providers = defaultdict(dict)
    for supplier in session.scalars(select(Supplier).where(Supplier.is_active == true())):
        for name in (supplier.code, supplier.legal_name):
            providers[normalized(name)][supplier.id] = supplier

    resolved = []
    for source in source_rows:
        row = dict(
            row=source["row"],
            reference=source["reference"],
            supplier=source["supplier"],
            concept=source["concept"],
            date=source["date"],
            currency=source["currency"],
            amount=source["amount"],
            line=source.get("line", ""),
            status="REVIEW",
        )
        try:
            if monthly and source["reason"]:
                raise ValueError(source["reason"])
            amount = import_amount(source["amount"], "Importe", round_amount=monthly)
            extras = import_amount(source.get("extras") or "0", "Cargos extra")
            row["amount"] = amount + extras
            if amount + extras <= 0:
                raise ValueError("El importe total debe ser mayor que cero")
            if monthly:
                if not source["date"] or not source["currency"]:
                    raise ValueError("Indica la fecha de registro y la moneda del Excel")
                if not source["concept"]:
                    raise ValueError("Selecciona el concepto de este proveedor y cuenta")
            company = normalized(source.get("company"))
            matches = [
                shipment
                for shipment in shipments[normalize_reference(source["reference"])].values()
                if not company or shipment.company_code == company
            ]
            if len(matches) != 1:
                raise ValueError(
                    "Referencia duplicada en los masters. Indica la empresa o corrige la referencia"
                    if matches
                    else "Referencia no encontrada para la empresa indicada"
                    if company
                    else "Referencia no encontrada en los masters"
                )
            [shipment] = matches
            if shipment.status == "CANCELLED":
                raise ValueError("La referencia está cancelada")
            suppliers = providers[normalized(source["supplier"])]
            if len(suppliers) != 1:
                raise ValueError(
                    "Proveedor ambiguo. Usa su código"
                    if suppliers
                    else "Proveedor activo no encontrado"
                )
            [supplier] = suppliers.values()
            concept = normalized(source["concept"])
            concept = CONCEPTS.get(concept, concept)
            if concept not in {"FREIGHT", "BROKER", "STORAGE"}:
                raise ValueError("Concepto no reconocido. Usa FREIGHT, BROKER o STORAGE")
            try:
                provided = invoice_date(source["date"], date1904)
            except (ValueError, OverflowError):
                raise ValueError("Fecha de provisión inválida. Usa dd/mm/aaaa") from None
            line = source.get("line", "")
            if line and not re.fullmatch(r"[0-9]{1,10}", line):
                raise ValueError("Línea debe ser un entero positivo")
            values = ProvisionCreate(
                shipment_id=shipment.id,
                supplier_id=supplier.id,
                provision_date=provided,
                month_accrued=month,
                amount=amount,
                extra_charges=extras,
                currency=normalized(source["currency"]),
                charge_code=concept,
                line_no=int(line) if line else 1,
            )
            row.update(
                reference=shipment.reference_raw,
                supplier=supplier.legal_name,
                company=shipment.company_code,
                concept=concept,
                date=provided,
                currency=values.currency,
            )
            resolved.append((row, values))
        except ValidationError as exc:
            fields = {error["loc"][0] if error["loc"] else "" for error in exc.errors()}
            row["reason"] = (
                "Usa moneda USD o MXN"
                if "currency" in fields
                else "Línea fuera de rango"
                if "line_no" in fields
                else "Revisa que la fecha pertenezca al mes seleccionado y que el total esté dentro del límite"
            )
            resolved.append((row, None))
        except ValueError as exc:
            row["reason"] = str(exc)
            resolved.append((row, None))
    return resolved


def provision_group(row):
    return row.shipment_id, row.supplier_id, row.charge_code


def same_provision(saved, values):
    return (
        all(
            getattr(saved, field) == getattr(values, field)
            for field in ("provision_date", "month_accrued", "amount", "extra_charges", "currency")
        )
        and saved.status != "CANCELLED"
    )


def booked_rows(session, sheet, digest, month):
    source = ReconciliationLog.after_values
    return dict(
        (row, provision)
        for row, provision in session.execute(
            select(source["source_row"].as_integer(), Provision)
            .select_from(ReconciliationLog)
            .join(Provision, Provision.id == ReconciliationLog.provision_id)
            .where(
                ReconciliationLog.event_type == "PROVISION_CREATED",
                source["source_sha256"].as_string() == digest,
                source["source_sheet"].as_string() == sheet,
                Provision.month_accrued == month,
            )
            .order_by(ReconciliationLog.occurred_at, ReconciliationLog.id)
        )
    )


def plan_import(session, resolved, booked):
    existing = defaultdict(dict)
    requested = defaultdict(set)
    shipment_ids = set()
    for row, values in resolved:
        if values:
            shipment_ids.add(values.shipment_id)
            if row["line"]:
                requested[provision_group(values)].add(values.line_no)
    for ids in chunks(sorted(shipment_ids)):
        for provision in session.scalars(select(Provision).where(Provision.shipment_id.in_(ids))):
            existing[provision_group(provision)][provision.line_no] = provision

    entries, planned = [], defaultdict(dict)
    booked_ids = {provision.id for provision in booked.values()}
    for row, values in resolved:
        if provision := booked.get(row["row"]):
            if provision.status == "CANCELLED":
                row["reason"] = "Esta fila se registró y la provisión fue cancelada"
            else:
                row.update(
                    status="DUPLICATE",
                    reason="Esta fila ya está registrada",
                    line=provision.line_no,
                    concept=provision.charge_code,
                    date=provision.provision_date,
                    currency=provision.currency,
                    amount=provision.total_amount,
                )
            continue
        if values is None:
            continue
        group = provision_group(values)
        saved, reserved = existing[group], planned[group]
        if not row["line"]:
            exact = [number for number, value in saved.items() if same_provision(value, values)]
            if len(exact) == 1:
                values.line_no = exact[0]
            elif exact or any(
                value.month_accrued == values.month_accrued and value.id not in booked_ids
                for value in saved.values()
            ):
                row["reason"] = (
                    "Ya hay provisiones de este mes para este concepto. Indica la línea exacta"
                )
                continue
            elif any(same_new_cost(value, values) for value in reserved.values()):
                row["reason"] = (
                    "Fila repetida en el Excel. Indica líneas distintas si son dos provisiones"
                )
                continue
            else:
                values.line_no = (
                    max(saved.keys() | reserved.keys() | requested[group], default=0) + 1
                )
                if values.line_no > 2147483647:
                    row["reason"] = "Indica un número de línea libre"
                    continue
        number = values.line_no
        row["line"] = number
        if number in reserved:
            row["reason"] = (
                "Línea repetida en el Excel para la misma referencia, proveedor y concepto"
            )
            continue
        reserved[number] = values
        if number in saved:
            if same_provision(saved[number], values):
                row.update(status="DUPLICATE", reason="Esta provisión ya está registrada")
            else:
                row["reason"] = "La línea ya está registrada con otros datos o en otro mes"
            continue
        row["status"] = "READY"
        entries.append((row, values))
    return entries


def same_new_cost(first, second):
    return all(
        getattr(first, field) == getattr(second, field)
        for field in ("provision_date", "amount", "extra_charges", "currency")
    )


def preview_data(session, data, parsed, user, *, lock=False):
    sheet, digest, date1904, source_rows, options = parsed
    resolved = resolve_rows(
        session, source_rows, data.period_month, date1904, lock=lock, monthly=options is not None
    )
    entries = plan_import(session, resolved, booked_rows(session, sheet, digest, data.period_month))
    rows = [row for row, _ in resolved]
    totals = defaultdict(Decimal)
    for row, _ in entries:
        totals[row["currency"]] += row["amount"]
    response = financial_json(
        dict(
            sheet=sheet,
            rows=rows,
            totals=totals,
            ready=len(entries),
            duplicates=sum(row["status"] == "DUPLICATE" for row in rows),
            review=sum(row["status"] == "REVIEW" for row in rows),
        )
    )
    if options is not None:
        response["monthly"] = options
    evidence = [
        str(user.id),
        data.filename,
        str(data.period_month),
        digest,
        response,
        [values.model_dump(mode="json") for _, values in entries],
    ]
    token = hashlib.sha256(
        json.dumps(evidence, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()
    return {**response, "preview_token": token}, entries


@router.post("/preview")
def preview(data: ImportSelection, session: DB, user: FinanceWriter):
    parsed = read_selection(data)
    period = session.get(AccountingPeriod, data.period_month)
    if period and period.status != "OPEN":
        raise HTTPException(409, "El mes seleccionado está cerrado para nuevas provisiones")
    return preview_data(session, data, parsed, user)[0]


@router.post("/confirm", status_code=201)
def confirm(data: ImportConfirmation, session: DB, user: FinanceWriter, request: Request):
    parsed = read_selection(data)
    ensure_period(session, user, request, data.period_month)
    result, entries = preview_data(session, data, parsed, user, lock=True)
    if result["preview_token"] != data.preview_token:
        raise HTTPException(409, "La carga cambió. Actualiza la revisión antes de registrar.")
    if not entries or (result["review"] and not data.ready_only):
        raise HTTPException(409, "Confirma el registro de las filas listas en la vista previa.")
    sheet, digest, _, _, monthly = parsed
    rows = register_provisions(
        session,
        user,
        request,
        [
            (
                values,
                row["company"],
                dict(
                    source_file=data.filename,
                    source_sheet=sheet,
                    source_row=row["row"],
                    source_sha256=digest,
                    **({"source_column": monthly["column"]} if monthly else {}),
                ),
            )
            for row, values in entries
        ],
    )
    commit(session)
    return dict(
        imported=len(rows),
        duplicates=result["duplicates"],
        pending=result["review"],
        period_month=data.period_month,
    )


@router.get("/template")
def template(user: FinanceWriter):
    ns = NS["s"]
    office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    package = "http://schemas.openxmlformats.org/package/2006/relationships"
    cells = "".join(
        f'<c r="{chr(65 + i)}1" t="inlineStr"><is><t>{escape(names[0])}</t></is></c>'
        for i, names in enumerate(HEADERS.values())
    )
    output = io.BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as book:
        book.writestr(
            "[Content_Types].xml",
            """
          <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
            <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
          </Types>""",
        )
        book.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{package}"><Relationship Id="r1" Type="{office}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        )
        book.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{ns}" xmlns:r="{office}"><sheets><sheet name="Provisiones" sheetId="1" r:id="r1"/></sheets></workbook>',
        )
        book.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<Relationships xmlns="{package}"><Relationship Id="r1" Type="{office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        )
        book.writestr(
            "xl/worksheets/sheet1.xml",
            f'<worksheet xmlns="{ns}"><sheetData><row r="1">{cells}</row></sheetData></worksheet>',
        )
    return Response(
        output.getvalue(),
        media_type=MIME,
        headers={"Content-Disposition": 'attachment; filename="Plantilla_Provisiones.xlsx"'},
    )
