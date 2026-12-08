"""Preview and register one month of provisions from an Excel workbook."""

import base64
import hashlib
import io
import json
import re
import unicodedata
from collections import defaultdict
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Annotated
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import Field, ValidationError
from sqlalchemy import select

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
from app.models import AccountingPeriod, Provision, Shipment, ShipmentIdentifier, Supplier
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


class ImportSelection(Schema):
    filename: Annotated[str, Field(min_length=1, max_length=255)]
    content_base64: Annotated[str, Field(min_length=1, max_length=14_000_000)]
    period_month: date


class ImportConfirmation(ImportSelection):
    preview_token: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


def header_key(value):
    return "".join(
        c for c in unicodedata.normalize("NFD", normalized(value)) if not unicodedata.combining(c)
    )


def read_selection(data):
    month_check(data.period_month)
    if not data.filename.lower().endswith(".xlsx"):
        raise HTTPException(422, "Selecciona un archivo .xlsx")
    try:
        content = base64.b64decode(data.content_base64, validate=True)
        with open_workbook(content) as book:
            sheet = next((name for name in book.sheets if header_key(name) == "PROVISIONES"), None)
            if sheet is None and len(book.sheets) == 1:
                sheet = next(iter(book.sheets))
            if sheet is None:
                raise ValueError("Nombra Provisiones a la hoja que deseas importar")
            aliases = {header_key(name): key for key, names in HEADERS.items() for name in names}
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
            return sheet, hashlib.sha256(content).hexdigest(), book.date1904, rows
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


def import_amount(value, column):
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d+)?", value):
        value = value.replace(",", "")
    try:
        result = Decimal(value)
        if (
            result.is_finite()
            and 0 <= result < Decimal("100000000000000")
            and result == (rounded := result.quantize(Decimal("0.0001")))
        ):
            return rounded
    except InvalidOperation:
        pass
    raise ValueError(f"{column} debe ser un número no negativo de hasta cuatro decimales")


def resolve_rows(session, source_rows, month, date1904, *, lock=False):
    refs = {normalize_reference(row["reference"]) for row in source_rows if row["reference"]}
    shipments = shipment_index(session, refs)
    if lock:
        ids = {sid for matches in shipments.values() for sid in matches}
        lock_shipments(session, ids)
        shipments = shipment_index(session, refs)
        if any(not matches.keys() <= ids for matches in shipments.values()):
            raise HTTPException(409, "Las referencias cambiaron. Genera una nueva vista previa.")
    providers = defaultdict(dict)
    for supplier in session.scalars(select(Supplier).where(Supplier.is_active.is_(True))):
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
            amount = import_amount(source["amount"], "Importe")
            extras = import_amount(source.get("extras") or "0", "Cargos extra")
            if amount + extras <= 0:
                raise ValueError("El importe total debe ser mayor que cero")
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
                amount=amount + extras,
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


def plan_import(session, resolved):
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
    for row, values in resolved:
        if values is None:
            continue
        group = provision_group(values)
        saved, reserved = existing[group], planned[group]
        if not row["line"]:
            exact = [number for number, value in saved.items() if same_provision(value, values)]
            if len(exact) == 1:
                values.line_no = exact[0]
            elif exact or any(
                value.month_accrued == values.month_accrued for value in saved.values()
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
    sheet, digest, date1904, source_rows = parsed
    resolved = resolve_rows(session, source_rows, data.period_month, date1904, lock=lock)
    entries = plan_import(session, resolved)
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
    if result["preview_token"] != data.preview_token or result["review"] or not entries:
        raise HTTPException(
            409, "La carga cambió o requiere revisión. Genera una nueva vista previa."
        )
    sheet, digest, _, _ = parsed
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
                ),
            )
            for row, values in entries
        ],
    )
    commit(session)
    return dict(imported=len(rows), duplicates=result["duplicates"], period_month=data.period_month)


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
