"""Read evidence of supplier settlement from an explicit accounts-payable worksheet."""

import re
from datetime import date
from typing import Annotated

from pydantic import Field, ValidationError

from app.invoice_excel import MAX_ROWS, invoice_date, normalized
from app.references import normalize_identifier
from app.schemas import Money, Schema
from app.xlsx import open_workbook

HEADERS = (
    "Empresa",
    "Proveedor",
    "Factura",
    "Moneda",
    "Importe factura",
    "Fecha de corte",
    "Pagado acumulado",
    "Comprobante",
)


class PaymentConfirmation(Schema):
    as_of: date
    paid_amount: Money
    evidence: Annotated[str, Field(min_length=1, max_length=200)]
    expected_version: Annotated[int, Field(ge=1)] | None = None


def read_payments(content):
    with open_workbook(content) as book:
        sheet = next((s for s in book.sheets if normalized(s) == "PAGOS"), None)
        if sheet is None and len(book.sheets) == 1:
            sheet = next(iter(book.sheets))
        if sheet is None:
            raise ValueError("Selecciona un Excel con una hoja llamada Pagos")
        rows = iter(book.rows(sheet))
        _, header, _ = next(rows, (0, {}, {}))
        columns = {normalized(value): col for col, value in header.items()}
        required = [key for key in HEADERS if key != "Importe factura"]
        missing = [key for key in required if normalized(key) not in columns]
        if missing:
            raise ValueError("Faltan columnas en la hoja Pagos: " + ", ".join(missing))
        records = []
        for number, values, formulas in rows:
            if number > MAX_ROWS + 1:
                raise ValueError("La hoja Pagos supera 20,000 filas")
            company, supplier, folio, currency, when, amount, evidence = (
                str(values.get(columns[normalized(key)], "") or "").strip() for key in required
            )
            if any(
                columns[normalized(key)] in formulas and not values.get(columns[normalized(key)])
                for key in required
            ):
                raise ValueError(f"Fila {number}: guarda el Excel con sus fórmulas calculadas")
            if not any((when, amount, evidence)):
                continue
            try:
                key = normalize_identifier(folio)
                cutoff = invoice_date(when, book.date1904)
                if re.fullmatch(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?", amount):
                    amount = amount.replace(",", "")
                confirmation = PaymentConfirmation(
                    as_of=cutoff, paid_amount=amount, evidence=evidence
                )
                if not company or not supplier or currency.upper() not in {"MXN", "USD"}:
                    raise ValueError
            except (ValueError, ValidationError, OverflowError):
                raise ValueError(
                    f"Fila {number}: revisa empresa, proveedor, folio, moneda, fecha de corte, "
                    "importe acumulado (hasta cuatro decimales) y comprobante"
                ) from None
            records.append(
                (
                    number,
                    normalized(company),
                    normalized(supplier),
                    key,
                    currency.upper(),
                    confirmation,
                )
            )
    if not records:
        raise ValueError(
            "Completa la fecha de corte, el pagado acumulado y el comprobante de al menos una factura"
        )
    return records
