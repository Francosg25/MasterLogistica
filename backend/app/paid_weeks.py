"""Match documents in confirmed-paid weekly folders to registered supplier invoices."""

import base64
import binascii
import hashlib
import json
import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from pathlib import PurePosixPath
from typing import Annotated, Literal
from uuid import UUID
from xml.etree import ElementTree as ET

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import select

from app.api import DB
from app.finance import Currency, FinanceWriter, commit, financial_json
from app.invoice_excel import normalized
from app.models import Invoice, InvoicePayment, Supplier
from app.payment_excel import PaymentConfirmation
from app.payments import store_confirmation
from app.references import normalize_identifier
from app.schemas import Schema
from app.xlsx import open_workbook

router = APIRouter(prefix="/api/v1/finance/payments/weeks", tags=["Carpetas de facturas pagadas"])


@dataclass
class Document:
    path: str
    vendor: str
    numbers: set[str]
    nested: bool
    kind: str
    issuer: str = ""
    tax_id: str = ""
    fiscal_uuid: str = ""


class WeekFile(Schema):
    path: Annotated[str, Field(min_length=1, max_length=1000)]
    content: Annotated[str, Field(max_length=14_000_000)] | None = None


class PaidWeek(Schema):
    company: Literal["MXG", "MXT"]
    currency: Currency
    as_of: date
    files: Annotated[list[WeekFile], Field(min_length=1, max_length=12000)]
    suppliers: Annotated[dict[str, UUID], Field(max_length=300)] = {}
    selected: Annotated[list[UUID], Field(max_length=6000)] = []
    fingerprint: str = ""


def key(value):
    return re.sub(r"[^A-Z0-9]", "", unicodedata.normalize("NFKD", str(value or "").upper()))


def legal(value):
    return re.sub(
        r"(SASDECV|SADECV|SDERLDECV|SNCDECV|SDERL|LLC|INCORPORATED|INC|SC)$", "", key(value)
    )


def folio(value):
    try:
        return normalize_identifier(str(value or ""))
    except ValueError:
        return ""


def pdf_keys(stem):
    # A proof of delivery can carry exactly the same folio as the invoice.
    name = stem.upper().strip()
    if re.search(
        r"^(POD|BOL|GUIA|PEDIMENTO|CARTA PORTE)\b|\b(CANCELLED|CANCELED|CANCELAD[AO])\b", name
    ):
        return set()
    name = re.sub(r"\s*\(\d+\)$|\s+(INVOICE AND POD|INV(?:OICE)?(?:\s+\d{6,8})?)$", "", name)
    name = re.sub(r"^(?:INVOICE|FACTURA|INV)\b[\s#:_-]*|^INVOICE_", "", name)
    names = {name}
    if match := re.fullmatch(r"(?:CFDI_)?[A-Z&Ñ0-9]{12,13}_\d{8}_([A-Z0-9-]+)", name):
        names.add(match[1])
    return {x for value in names if (x := folio(value))}


def layout_rows(raw, company):
    entries = []
    with open_workbook(raw) as book:
        for sheet in book.sheets:
            columns = {}
            for number, values, _ in book.rows(sheet):
                if not columns:
                    headers = {normalized(v): k for k, v in values.items() if v}
                    invoice = next(
                        (
                            headers[k]
                            for k in ("INVOICE #", "INVOICE NO", "FOLIO FACTURA", "FACTURA")
                            if k in headers
                        ),
                        None,
                    )
                    if invoice and "SUPPLIER" in headers:
                        columns = {
                            "folio": invoice,
                            "supplier": headers["SUPPLIER"],
                            "company": headers.get("MXT/MXG"),
                            "reference": headers.get("REFERENCIA"),
                        }
                    elif number >= 10:
                        break
                    continue
                row = {k: str(values.get(c) or "").strip() for k, c in columns.items()}
                if row["company"] and normalized(row["company"]) != company:
                    continue
                if (number_key := folio(row["folio"])) and row["supplier"]:
                    if len(entries) >= 20000:
                        raise ValueError("El layout contiene más de 20,000 filas de facturas")
                    entries.append((number_key, legal(row["supplier"]), folio(row["reference"])))
    return entries


def read_week(data):
    documents, issues, layouts = [], [], defaultdict(set)
    folders = set()
    skipped = size = 0
    for file in data.files:
        path = PurePosixPath(file.path)
        parts = path.parts
        if path.is_absolute() or ".." in parts or "\\" in file.path:
            raise HTTPException(422, "El archivo contiene una ruta no válida")
        locations = [i for i, p in enumerate(parts[:-1]) if p.upper() in {"MXG", "MXT"}]
        if len(locations) != 1 or locations[0] + 2 >= len(parts):
            if not locations or len(locations) > 1:
                issues.append(
                    {
                        "path": file.path,
                        "reason": "Falta una carpeta inequívoca MXG o MXT seguida del proveedor",
                    }
                )
            continue
        index = locations[0]
        if parts[index].upper() != data.company:
            skipped += 1
            continue
        vendor, suffix = parts[index + 1], path.suffix.lower()
        folders.add(vendor)
        if suffix not in {".xml", ".xlsx", ".pdf"}:
            continue
        nested = any(p.lower().endswith(".zip") for p in parts[index + 2 : -1])
        try:
            if suffix == ".pdf":
                keys = pdf_keys(path.stem)
                if keys:
                    documents.append(Document(file.path, vendor, keys, nested, "PDF"))
                else:
                    skipped += 1
                continue
            size += len(file.content or "")
            if size > 14_000_000:
                raise HTTPException(413, "Los XML y layouts superan 10 MB")
            raw = base64.b64decode(file.content or "", validate=True)
            if suffix == ".xlsx":
                layouts[vendor].update(layout_rows(raw, data.company))
                continue
            if (
                b"<!DOCTYPE" in raw.replace(b"\0", b"").upper()
                or b"<!ENTITY" in raw.replace(b"\0", b"").upper()
            ):
                raise ValueError("XML con declaraciones externas")
            root = ET.fromstring(raw)
            ns, _, tag = root.tag.rpartition("}")
            if tag != "Comprobante" or ns not in {
                "{http://www.sat.gob.mx/cfd/4",
                "{http://www.sat.gob.mx/cfd/3",
            }:
                issues.append(
                    {"path": file.path, "reason": "Formato XML sin folio fiscal reconocido"}
                )
                continue
            if root.get("TipoDeComprobante") != "I":
                skipped += 1
                continue
            issuer = root.find(ns + "}Emisor")
            number = root.get("Folio") or ""
            if issuer is None or not number:
                raise ValueError("Falta el emisor o folio")
            keys = {folio((root.get("Serie") or "") + number), folio(number)} - {""}
            stamp = root.find(".//{http://www.sat.gob.mx/TimbreFiscalDigital}TimbreFiscalDigital")
            documents.append(
                Document(
                    file.path,
                    vendor,
                    keys,
                    nested,
                    "XML",
                    legal(issuer.get("Nombre")),
                    key(issuer.get("Rfc")),
                    (stamp.get("UUID") or "").upper() if stamp is not None else "",
                )
            )
        except (ValueError, binascii.Error, ET.ParseError):
            issues.append({"path": file.path, "reason": "No se pudo leer el XML o layout"})
    return documents, layouts, issues, sorted(folders), skipped


def match_documents(data, registered):
    docs, layouts, review, folders, skipped = read_week(data)
    invoices = {}
    by_number = defaultdict(set)
    names = {}
    for row in registered:
        invoices[row.id] = row
        names[row.supplier_id] = {legal(row.legal_name), legal(row.code)} - {""}
        by_number[row.invoice_number_normalized].add(row.id)
    layout_folios = defaultdict(set)
    by_reference = defaultdict(set)
    for vendor, entries in layouts.items():
        for number, supplier, reference in entries:
            layout_folios[(vendor, number)].add(supplier)
            if reference:
                by_reference[(vendor, reference)].add(number)
    evidence = defaultdict(set)
    # An XML with the same basename establishes the identity of the paired PDF.
    xml_stems = {
        str(PurePosixPath(d.path).with_suffix("")).casefold() for d in docs if d.kind == "XML"
    }
    fiscal_ids = defaultdict(set)
    for document in docs:
        path, vendor, keys = document.path, document.vendor, document.numbers
        kind, nested, issuer, rfc = document.kind, document.nested, document.issuer, document.tax_id
        if kind == "PDF" and str(PurePosixPath(path).with_suffix("")).casefold() in xml_stems:
            skipped += 1
            continue
        numbers = set(keys)
        if kind == "PDF" and not nested:
            for value in keys:
                numbers.update(by_reference.get((vendor, value), set()))
        if kind == "XML":
            # Some layouts record only the numeric part of an alphanumeric fiscal folio.
            for value in keys:
                short = re.fullmatch(r"[A-Z]+0+([1-9][0-9]{3,})", value)
                if short and (vendor, short[1]) in layout_folios:
                    numbers.add(short[1])
        candidates = set()
        for number in numbers:
            for match in by_number.get(number, ()):
                row = invoices[match]
                identifiers = names[row.supplier_id]
                in_layout = bool(identifiers & layout_folios[(vendor, number)])
                folder_match = (
                    legal(vendor) in identifiers or data.suppliers.get(vendor) == row.supplier_id
                )
                issuer_match = issuer in identifiers or bool(
                    rfc and row.tax_id and rfc == key(row.tax_id)
                )
                if data.suppliers.get(vendor) not in (None, row.supplier_id):
                    continue
                if kind == "XML" and row.tax_id and rfc and rfc != key(row.tax_id):
                    continue
                if kind == "XML" and not issuer_match:
                    continue
                if in_layout or folder_match or (kind == "XML" and issuer_match and not nested):
                    candidates.add(match)
        if len(candidates) != 1:
            if candidates:
                reason = "Varias facturas compatibles para el mismo documento"
            elif any(by_number.get(number) for number in numbers):
                reason = "El folio existe, pero el proveedor o el emisor no coincide"
            elif kind == "XML":
                reason = "El folio del XML no aparece en las facturas de esta empresa y moneda"
            elif nested:
                reason = "PDF de un paquete sin folio identificable en las facturas registradas"
            else:
                reason = "El nombre del PDF y el layout no identifican un folio registrado"
            review.append(
                {
                    "path": path,
                    "reason": reason,
                    "vendor": vendor,
                    "folios": sorted(numbers),
                }
            )
            continue
        match = candidates.pop()
        if invoices[match].issue_date > data.as_of:
            review.append(
                {
                    "path": path,
                    "reason": "La fecha de factura es posterior a la fecha de pago elegida",
                }
            )
            continue
        evidence[match].add(path)
        if document.fiscal_uuid:
            fiscal_ids[match].add(document.fiscal_uuid)
    for match, uuids in fiscal_ids.items():
        if len(uuids) > 1:
            for path in sorted(evidence.pop(match)):
                review.append(
                    {
                        "path": path,
                        "reason": "El mismo folio de proveedor tiene varios UUID fiscales",
                    }
                )
    return invoices, evidence, review, folders, skipped


def week_plan(session, data):
    query = (
        select(
            Invoice.id,
            Invoice.supplier_id,
            Invoice.invoice_number_raw,
            Invoice.invoice_number_normalized,
            Invoice.gross_amount,
            Invoice.issue_date,
            Supplier.legal_name,
            Supplier.code,
            Supplier.tax_id,
        )
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(
            Invoice.company_code == data.company,
            Invoice.currency == data.currency,
            Invoice.status.not_in(("CANCELLED", "REJECTED")),
        )
    )
    invoices, evidence, review, folders, skipped = match_documents(data, session.execute(query))
    history = defaultdict(list)
    for entry in session.scalars(
        select(InvoicePayment)
        .where(InvoicePayment.invoice_id.in_(evidence))
        .order_by(InvoicePayment.as_of)
    ):
        history[entry.invoice_id].append(entry)
    rows = []
    for id_, files in sorted(evidence.items(), key=lambda pair: str(pair[0])):
        row = invoices[id_]
        prior = [p for p in history[id_] if p.as_of <= data.as_of]
        already = bool(prior and prior[-1].paid_amount == row.gross_amount)
        if not already and any(
            p.as_of >= data.as_of and p.paid_amount < row.gross_amount for p in history[id_]
        ):
            review.append(
                {
                    "path": min(files),
                    "reason": "Una confirmación existente indica otro saldo en esa fecha o después",
                }
            )
            continue
        rows.append(
            dict(
                id=str(id_),
                folio=row.invoice_number_raw,
                supplier=row.legal_name,
                amount=str(row.gross_amount),
                paths=sorted(files),
                already=already,
            )
        )
    fingerprint = hashlib.sha256(
        json.dumps(
            [data.company, data.currency, data.as_of.isoformat(), rows], sort_keys=True
        ).encode()
    ).hexdigest()
    return dict(rows=rows, review=review, folders=folders, skipped=skipped, fingerprint=fingerprint)


@router.post("/preview")
def preview_week(data: PaidWeek, session: DB, user: FinanceWriter):
    return week_plan(session, data)


@router.post("/confirm")
def confirm_week(data: PaidWeek, session: DB, user: FinanceWriter, request: Request):
    selected = set(data.selected)
    if not selected:
        raise HTTPException(422, "Selecciona al menos una factura")
    # Lock invoice headers in a stable order, then revalidate the same documents and balances.
    invoices = {
        i.id: i
        for i in session.scalars(
            select(Invoice).where(Invoice.id.in_(selected)).order_by(Invoice.id).with_for_update()
        )
    }
    plan = week_plan(session, data)
    chosen = {UUID(row["id"]): row for row in plan["rows"] if UUID(row["id"]) in selected}
    if selected != chosen.keys():
        raise HTTPException(409, "Cambió el cruce. Revisa la semana otra vez")
    if all(row["already"] for row in chosen.values()):
        return {"saved": 0, "unchanged": len(chosen)}
    if data.fingerprint != plan["fingerprint"]:
        raise HTTPException(
            409, "El cruce cambió después de la revisión. Vuelve a revisar la semana"
        )
    history = defaultdict(list)
    for entry in session.scalars(
        select(InvoicePayment)
        .where(InvoicePayment.invoice_id.in_(selected))
        .order_by(InvoicePayment.as_of)
    ):
        history[entry.invoice_id].append(entry)
    saved, periods = 0, set()
    for id_, row in chosen.items():
        if row["already"]:
            continue
        path = row["paths"][0]
        label = path if len(path) <= 190 else path[:80] + "…" + path[-109:]
        confirmation = PaymentConfirmation(
            as_of=data.as_of, paid_amount=row["amount"], evidence=label
        )
        saved += store_confirmation(
            session,
            user,
            request,
            invoices[id_],
            history[id_],
            confirmation,
            periods,
            source={"kind": "PAID_WEEK", "files": row["paths"]},
        )
    commit(session)
    return financial_json({"saved": saved, "unchanged": len(chosen) - saved})
