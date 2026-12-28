"""Preview an Excel price list or a ZIP of bids without executing or extracting files."""

import io
import re
import unicodedata
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import PurePosixPath
from zipfile import BadZipFile, LargeZipFile, ZipFile
from zlib import error as ZlibError

from pydantic import ValidationError

from app.references import OPERATIONS, reference_operation
from app.tariff_catalog import MAX_ROWS, Offer, Rate
from app.xlsx import MAX_FILE, open_workbook

FIELDS = {
    "EMPRESA": "company",
    "PROVEEDOR": "supplier",
    "CONCEPTO": "concept",
    "OPERACION": "operation",
    "ORIGEN": "origin",
    "DESTINO": "destination",
    "DESDE": "start",
    "HASTA": "end",
    "MONEDA": "currency",
    "UNIDAD": "unit",
    "TARIFA": "price",
}
PRICES = {
    "PRECIO POR KG",
    "FULL COST",
    "SINGLE COST",
    "SENCILLO COST",
    "SINGLE DRIVER",
    "TEAM DRIVER",
    "SENCILLO",
    "REDONDO",
    "COSTO",
    "TARIFA",
}


def norm(value):
    return "".join(
        c for c in unicodedata.normalize("NFD", value.upper()) if not unicodedata.combining(c)
    )


def money(value):
    if not re.fullmatch(r"[0-9]{1,14}(?:[.][0-9]{1,20})?", value):
        return ""
    try:
        amount = Decimal(value)
        rounded = amount.quantize(Decimal(".0001"))
        if rounded <= 0 or abs(rounded - amount) > Decimal("0.00000001"):
            return ""
        return format(rounded, "f").rstrip("0").rstrip(".")
    except InvalidOperation:
        return ""


def excel_date(text, epoch1904):
    if text.isdigit() and 30000 < int(text) < 80000:
        epoch = date(1904, 1, 1) if epoch1904 else date(1899, 12, 30)
        return (epoch + timedelta(days=int(text))).isoformat()
    return text


def approved_row(fields, row, source, epoch1904):
    data = {k: row.get(column, "") for k, column in fields.items()}
    for k in ("unit", "currency", "concept", "company"):
        data[k] = data[k].upper()
    data["operation"] = reference_operation(data["operation"])
    data["price"] = money(data["price"])
    for k in ("start", "end"):
        data[k] = excel_date(data[k], epoch1904)[:7] if data[k].isdigit() else data[k]
    return Rate(**data, source=source).model_dump()


def index(column):
    number = 0
    for letter in column:
        number = 26 * number + ord(letter) - 64
    return number


def bid_blocks(header, above):
    """One sheet can contain multiple horizontal bids with distinct route columns."""
    columns = sorted(header, key=index)
    result = []
    for i, price in enumerate(columns):
        label = header[price].replace("$", "").strip()
        label = " ".join(label.split())
        currency = next((code for code in ("MXN", "USD") if label.endswith(" " + code)), "")
        label = label.removesuffix(" " + currency)
        if label not in PRICES:
            continue
        route = columns[:i]
        origin = next((k for k in reversed(route) if header[k] in ("ORIGIN", "ORIGEN")), "")
        dest = next(
            (k for k in reversed(route) if header[k] in ("DESTINATION", "DESTINO", "DESTINO 1")), ""
        )
        if not origin or not dest:
            continue
        # Never combine different forwarders across a Vigencia boundary.
        left = max((j + 1 for j, k in enumerate(route) if header[k] == "VIGENCIA"), default=0)
        right = next(
            (j for j in range(i + 1, len(columns)) if header[columns[j]] == "VIGENCIA"),
            len(columns),
        )
        providers = [k for k in columns[left:right] if header[k] in ("FORWARDER", "TRANSPORTISTA")]
        vendor = above.get(price, "") if label == "TARIFA" and not providers else ""
        if len(providers) != 1 and not vendor:
            continue
        operation = next((k for k in reversed(route) if header[k] in ("I/E", "I", "EXPO")), "")
        kind = next((k for k in reversed(route) if header[k] in ("TYPE", "TIPO")), "")
        expiry = columns[right] if right < len(columns) else ""
        stops = [k for k in route if re.fullmatch(r"DESTINO [2-9]", header[k])]
        result.append(
            (
                price,
                label,
                origin,
                dest,
                operation,
                kind,
                providers[0] if providers else "",
                vendor,
                expiry,
                currency,
                stops,
            )
        )
    return result


def bids(blocks, values, source, epoch1904):
    for (
        price,
        label,
        origin,
        dest,
        operation,
        kind,
        provider,
        vendor,
        expiry,
        currency,
        stops,
    ) in blocks:
        supplier = values.get(provider, "") or vendor
        amount = money(values.get(price, ""))
        op = reference_operation(values.get(operation, ""))
        if op == "EXPO":
            op = "LE"
        if (
            not amount
            or op not in OPERATIONS
            or not values.get(origin)
            or not values.get(dest)
            or not supplier
            or norm(supplier) in {"N/A", "NA", "N/D", "-"}
            or not any(x.isalpha() for x in supplier)
            or re.search(r"(?:19|20)\d{2}\b", supplier)
            or len(supplier) > 80
            or any(values.get(k) for k in stops)
        ):
            continue
        try:
            yield Offer(
                operation=op,
                supplier=supplier,
                price=amount,
                origin=values[origin],
                destination=values[dest],
                unit="KG" if label == "PRECIO POR KG" else "SERVICIO",
                currency=currency,
                detail=" · ".join(filter(None, [values.get(kind), label])),
                validity=excel_date(values.get(expiry, ""), epoch1904),
                source=source + " " + price,
            ).model_dump()
        except ValidationError:
            continue


class LimitExceeded(ValueError):
    pass


def scan(content, filename, budget):
    prices, offers, errors = [], [], []
    with open_workbook(content) as book:
        if len(book.sheets) > 80:
            raise ValueError("Demasiadas hojas")
        for sheet in book.sheets:
            previous, fields, blocks = {}, {}, []
            for number, raw, _ in book.rows(sheet):
                budget[0] -= 1
                if budget[0] < 0:
                    raise LimitExceeded("Demasiadas filas. Importa los libros por separado.")
                if len(raw) > 600:
                    raise ValueError("Demasiadas columnas")
                row = {k: " ".join(v.split()) for k, v in raw.items() if v and v.strip()}
                if not row:
                    continue
                source = f"{filename[:180]} · {sheet[:60]} · {number}"
                header = {k: norm(v) for k, v in row.items()}
                if set(FIELDS).issubset(header.values()):
                    fields = {FIELDS[v]: k for k, v in header.items() if v in FIELDS}
                    if sum(v in FIELDS for v in header.values()) != len(fields):
                        raise ValueError("Encabezados duplicados")
                    continue
                if fields:
                    if not any(row.get(fields[k]) for k in ("price", "currency")):
                        continue
                    try:
                        prices.append(approved_row(fields, row, source, book.date1904))
                    except ValidationError:
                        errors.append(source)
                elif {"ORIGIN", "ORIGEN"}.intersection(header.values()):
                    blocks = bid_blocks(header, previous)
                elif blocks:
                    offers.extend(bids(blocks, row, source, book.date1904))
                previous = row
                if max(len(offers), len(prices)) > MAX_ROWS:
                    raise LimitExceeded("Demasiadas tarifas en un libro.")
    return prices, offers, errors


def read_rates(data):
    rates, offers, skipped, errors = [], [], [], []
    total = 0
    books = 0
    budget = [120000]
    try:
        with ZipFile(io.BytesIO(data)) as archive:
            direct = "xl/workbook.xml" in archive.namelist()
            members = [None] if direct else [f for f in archive.infolist() if not f.is_dir()]
            if len(members) > 2000:
                raise ValueError("Demasiados archivos dentro del ZIP.")
            files = [f for f in members if f is None or f.filename.lower().endswith(".xlsx")]
            if not files or len(files) > 120:
                raise ValueError("Selecciona un Excel o un ZIP con entre 1 y 120 libros .xlsx.")
            if sum(f.file_size for f in files if f) > 150 * 1024**2:
                raise ValueError("Los libros superan 150 MB.")
            for member in files:
                name = PurePosixPath(member.filename.replace("\\", "/")).name if member else "Excel"
                if member and (member.file_size > MAX_FILE or member.flag_bits & 1):
                    skipped.append(name)
                    continue
                try:
                    blob = archive.read(member) if member else data
                    with ZipFile(io.BytesIO(blob)) as inner:
                        total += sum(x.file_size for x in inner.infolist())
                    if total > 400 * 1024**2:
                        raise LimitExceeded("Los libros descomprimidos superan 400 MB.")
                    rows, quotes, invalid = scan(blob, name, budget)
                except LimitExceeded:
                    raise
                except (ValueError, BadZipFile, RuntimeError, OSError, ZlibError, OverflowError):
                    skipped.append(name)
                    continue
                errors.extend(invalid)
                if not rows and not quotes:
                    skipped.append(name)
                    continue
                books += 1
                rates.extend(rows)
                offers.extend(quotes)
                if max(len(rates), len(offers)) > MAX_ROWS:
                    raise ValueError("Hay más de 5,000 registros. Divide el archivo.")
    except (BadZipFile, LargeZipFile, OSError, ZlibError):
        raise ValueError("Elige un .xlsx o .zip válido.") from None
    return dict(
        rates=rates,
        offers=offers,
        books=books,
        skipped=skipped,
        ignored=len(members) - len(files),
        invalid=len(errors),
        examples=errors[:5],
    )
