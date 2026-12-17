"""Read the consolidated XLSX without executing formulas or loading external links."""

import hashlib
import re
import unicodedata
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from app.xlsx import open_workbook

MAX_ROWS = 20000
MONEY = Decimal("0.0001")


def normalized(value):
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).upper().split())


def money(value):
    try:
        result = Decimal(str(value).strip().replace(",", "").replace("$", ""))
        if not result.is_finite() or abs(result) >= Decimal("100000000000000"):
            raise ValueError("Importe fuera de rango")
        return result.quantize(MONEY, rounding=ROUND_HALF_UP)
    except (InvalidOperation, TypeError):
        raise ValueError(
            "USD AMOUNT vacío o no numérico; guarda el Excel con sus fórmulas calculadas"
        ) from None


def invoice_date(value, date1904=False):
    if not value:
        raise ValueError("Falta INVOICE DATE")
    if re.fullmatch(r"\d+(\.\d+)?", str(value)):
        base = datetime(1904, 1, 1) if date1904 else datetime(1899, 12, 30)
        result = (base + timedelta(days=float(value))).date()
    else:
        result = None
        for fmt in ("%Y-%m-%d", "%Y-%m-%dT%H:%M:%S", "%d/%m/%Y", "%d-%m-%Y"):
            try:
                result = datetime.strptime(str(value).strip(), fmt).date()
                break
            except ValueError:
                pass
        if result is None:
            raise ValueError("INVOICE DATE no es una fecha válida (usa dd/mm/aaaa)")
    if not date(1990, 1, 1) <= result <= date(2100, 12, 31):
        raise ValueError("INVOICE DATE fuera de rango")
    return result.isoformat()


def account_number(value):
    # Account numbers are identifiers, not amounts. Preserve leading zeroes.
    # Free-text notes and empty cells have no assigned account.
    value = str(value or "").strip()
    if re.fullmatch(r"[0-9]{1,40}(?:\.0+)?", value):
        return value.split(".")[0]
    return None


def read_consolidated(content):
    with open_workbook(content) as book:
        sheet = next((name for name in book.sheets if normalized(name) == "CONSOLIDADO 2026"), None)
        if sheet is None:
            sheet = next(
                (name for name in book.sheets if normalized(name).startswith("CONSOLIDADO ")), None
            )
        if sheet is None:
            raise ValueError("No se encontró la hoja CONSOLIDADO 2026 o CONSOLIDADO <año>")
        headers, records = {}, []
        for row_no, values, formulas in book.rows(sheet):
            if row_no > MAX_ROWS + 1:
                raise ValueError("La hoja supera 20,000 filas")
            if row_no == 1:
                # First TYPE is the charge concept; the second is transport operation.
                for col, value in values.items():
                    headers.setdefault(normalized(value), col)
                # The consolidated format has two ACCOUNT headers (AE and AG).
                # AE is the booked account; never substitute AG when AE is empty.
                headers.pop("ACCOUNT", None)
                if normalized(values.get("AE")) == "ACCOUNT":
                    headers["ACCOUNT"] = "AE"
                required = {
                    "MXT/MXG",
                    "SUPPLIER",
                    "TYPE",
                    "REFERENCIA",
                    "INVOICE #",
                    "INVOICE DATE",
                    "USD AMOUNT",
                }
                missing = required - headers.keys()
                if missing:
                    raise ValueError("Faltan columnas: " + ", ".join(sorted(missing)))
                continue

            def get(name, values=values):
                return values.get(headers.get(name))

            if not any(get(name) for name in ("INVOICE #", "REFERENCIA", "SUPPLIER")):
                continue
            problems = []
            try:
                amount = money(get("USD AMOUNT"))
                if amount <= 0:
                    problems.append("Importe cero o negativo: revisar reparto o nota de crédito")
            except ValueError as error:
                amount = None
                problems.append(str(error))
            try:
                issued = invoice_date(get("INVOICE DATE"), book.date1904)
            except (ValueError, OverflowError):
                issued = None
                problems.append("Revisar INVOICE DATE; usa una fecha Excel o dd/mm/aaaa")
            concept = normalized(get("TYPE"))
            if concept == "OTROS":
                concept = "OTHER"
            if concept not in {"FREIGHT", "BROKER", "STORAGE", "OTHER"}:
                problems.append("Concepto TYPE no reconocido")
            if not get("INVOICE #"):
                problems.append("Falta INVOICE #")
            records.append(
                dict(
                    row=row_no,
                    company=normalized(get("MXT/MXG")),
                    supplier=str(get("SUPPLIER") or "").strip(),
                    invoice_number=str(get("INVOICE #") or "").strip(),
                    reference=str(get("REFERENCIA") or "").strip(),
                    charge_code=concept,
                    account_code=account_number(get("ACCOUNT")),
                    usd_amount=str(amount) if amount is not None else None,
                    issue_date=issued,
                    errors=problems,
                    source={
                        name: get(name)
                        for name in (
                            "ITEM",
                            "WEEK",
                            "MOUTH",
                            "CURRENCY",
                            "SUB-TOTAL",
                            "IVA",
                            "RETENTION",
                            "PAGO DE IMPUESTOS",
                            "PAGO A TERCEROS",
                            "TOTAL",
                            "USD AMOUNT",
                            "PRO NUMBER/ TRACKING #",
                            "PEDIMENTO",
                            "ACCOUNT",
                        )
                    },
                    usd_formula=formulas.get(headers["USD AMOUNT"]),
                )
            )
    if not records:
        raise ValueError("La hoja no contiene movimientos")
    return {
        "sheet": sheet,
        "sha256": hashlib.sha256(content).hexdigest(),
        "rows": records,
    }
