"""Read only the two internal lookup ranges used by the logistics templates."""

from functools import lru_cache
from itertools import islice
from math import isfinite

from app.master_excel import ERROR_VALUES, key
from app.xlsx import open_workbook


def formula_catalog(book, code):
    if code not in {"ANDREA", "DENI", "MAG", "NAT"}:
        return {}
    rates, security = {}, {}
    for sheet in book.sheets:
        title = key(sheet)
        if title not in {"BD", "SC SAF S"}:
            continue
        # Ignore the formatted tail of the Excel sheets and never follow external links.
        for number, cells, _ in islice(book.rows(sheet), 5000):
            if number == 1:
                continue
            if title == "BD":
                try:
                    month = int(cells.get("R") or "")
                    rate = float(cells.get("S") or "")
                except ValueError:
                    continue
                if 1 <= month <= 12 and isfinite(rate) and rate > 0:
                    rates.setdefault(str(month), format(rate, ".15g"))
            else:
                carrier = (cells.get("B") or "").strip().upper()
                status = (cells.get("C") or "").strip()
                if (
                    0 < len(carrier) <= 250
                    and 0 < len(status) <= 250
                    and status not in ERROR_VALUES
                ):
                    security.setdefault(carrier, status)
    return {"rates": rates, "security": security}


@lru_cache(maxsize=8)
def _source_catalog(path, code, modified, size):
    with open_workbook(path) as book:
        return formula_catalog(book, code)


def configured_catalog(path, code):
    if path and code in {"ANDREA", "DENI", "MAG", "NAT"}:
        try:
            stat = path.stat()
            return _source_catalog(path, code, stat.st_mtime_ns, stat.st_size)
        except (OSError, ValueError):
            # An unavailable network share must not prevent opening the saved master.
            pass
    return {}
