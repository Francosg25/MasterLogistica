"""Accounting workbook inputs and indivisible monthly cost assignments."""

import re
from bisect import bisect_left
from collections import defaultdict
from decimal import ROUND_HALF_UP, Decimal
from itertools import takewhile

from app.invoice_excel import account_number, money, normalized
from app.provision_import import MONTH_NAMES
from app.xlsx import open_workbook

D = Decimal


def decimal_amount(value):
    return value.quantize(D("0.0001"), rounding=ROUND_HALF_UP)


def validate_weights(weights):
    if set(weights) != {"I", "O"} or set(weights["I"]) != set(weights["O"]):
        raise ValueError(
            "Se requieren porcentajes de importación y exportación para las mismas BU."
        )
    for table in weights.values():
        if not 1 <= len(table) <= 50 or any(
            not re.fullmatch(r"M(?!00$)\d{2}", k) or not v.is_finite() or not 0 <= v <= 1
            for k, v in table.items()
        ):
            raise ValueError("Revisa los códigos de BU y sus porcentajes. M00 no es un destino.")
        if abs(sum(table.values()) - 1) > D("0.0000001"):
            raise ValueError("Los porcentajes de cada flujo deben sumar 100 %.")


def read_weights(content, month):
    names = MONTH_NAMES[month.month - 1]
    with open_workbook(content) as book:
        sheets = [s for s in book.sheets if normalized(s) in names]
        if len(sheets) != 1:
            raise ValueError(
                "No se encontró una hoja única para el mes elegido en Accounting Freights Alloc."
            )
        rows = {i: r for i, r, _ in takewhile(lambda x: x[0] <= 8, book.rows(sheets[0]))}
        header = rows.get(2, {})
        cols = {
            k: normalized(v)
            for k, v in header.items()
            if k not in ("A", "B", "C") and normalized(v).startswith("M")
        }
        if normalized(header.get("B")) != "M00" or len(set(cols.values())) != len(cols):
            raise ValueError("Revisa el encabezado M00 y las BU en la fila 2.")
        try:
            weights = {
                flow: {bu: D(rows[i][k]) for k, bu in cols.items()}
                for flow, i in (("I", 1), ("O", 8))
            }
        except (KeyError, TypeError, ArithmeticError):
            raise ValueError(
                "Guarda el Excel con los porcentajes calculados en las filas 1 y 8."
            ) from None
        validate_weights(weights)
        return weights


def read_working(content):
    """The work sheet can enrich a live row, never create or replace a shipment."""
    with open_workbook(content) as book:
        sheet = next((s for s in book.sheets if normalized(s) == "HT MASTER"), None)
        if not sheet:
            raise ValueError("Elige el libro que contiene HT MASTER.")
        source = book.rows(sheet)
        _, head, _ = next(source, (0, {}, {}))
        if normalized(head.get("A")) != "REFERENCE" or normalized(head.get("J")) != "BU":
            raise ValueError("Revisa las columnas A y J de HT MASTER.")
        items = []
        for i, r, _ in source:
            if not normalized(r.get("A")):
                continue
            if len(items) >= 10000:
                raise ValueError("El máximo es de 10,000 líneas de trabajo.")
            try:
                usd = money(r.get("M"))
            except ValueError:
                usd = None
            items.append(
                dict(
                    row=i,
                    reference=r["A"],
                    company=r.get("I") or "",
                    supplier=r.get("H") or "",
                    unit=normalized(r.get("J")),
                    amount=usd,
                    account=account_number(r.get("N")) or "",
                )
            )
        return dict(fx=head.get("O"), items=items)


def refine(items, units, actual, targets):
    """Exchange whole lines across destinations when doing so reduces total error."""
    if len(items) > 800:
        return
    ordered = sorted(items, key=lambda r: (r["balance"], r["key"]))
    for _ in range(18):
        buckets = defaultdict(list)
        for r in ordered:
            buckets[r["unit"]].append((r["balance"], r["key"], r))
        best = zero = D(0)
        swap = None
        for old in units:
            excess = actual[old] - targets[old]
            if excess <= 0:
                continue
            for dest in units:
                need = targets[dest] - actual[dest]
                if need <= 0:
                    continue
                options = [(zero, "", None), *buckets[dest]]
                for amount, _, row in buckets[old]:
                    index = bisect_left(options, (amount - min(excess, need),))
                    for small, _, other in options[max(0, index - 1) : index + 1]:
                        delta = amount - small
                        gain = excess + need - abs(excess - delta) - abs(need - delta)
                        if gain > best:
                            best = gain
                            swap = old, dest, row, other, delta
        if not swap:
            break
        old, dest, row, other, delta = swap
        row["unit"] = dest
        if other:
            other["unit"] = old
        actual[dest] += delta
        actual[old] -= delta


def distribute(rows, weights):
    """Assign one line to one BU. Preserve amounts, separate company/account/flow."""
    groups = defaultdict(list)
    for row in rows:
        if row["state"] == "ready" and row["original"] == "M00":
            groups[row["company"], row["account"], row["flow"]].append(row)
    result = []
    for (company, account, flow), items in sorted(groups.items()):
        ratios = weights[flow]
        base = sum(r["balance"] for r in items)
        targets = {k: base * v / sum(ratios.values()) for k, v in ratios.items()}
        actual = dict.fromkeys(targets, D(0))
        # Fit smaller goals first and leave the largest as the residual bucket.
        units = sorted((k for k, v in ratios.items() if v), key=lambda k: (ratios[k], k))
        pending = sorted((r["balance"], r["key"], r) for r in items)
        for unit in units:
            while pending:
                gap = targets[unit] - actual[unit]
                idx = bisect_left(pending, (gap,))
                candidates = {max(0, idx - 1), min(idx, len(pending) - 1)}
                best = min(candidates, key=lambda j: (abs(pending[j][0] - gap), j))
                if unit != units[-1] and abs(pending[best][0] - gap) >= gap:
                    break
                amount, _, line = pending.pop(best)
                line["unit"] = unit
                actual[unit] += amount
        # Improve the largest residuals by moving a whole row only when both
        # the assignment and its reduction in absolute error are deterministic.
        for line in sorted(items, key=lambda r: (-r["balance"], r["key"])):
            old = line["unit"]
            dest = max(units, key=lambda k: targets[k] - actual[k])
            excess = actual[old] - targets[old]
            need = targets[dest] - actual[dest]
            a = line["balance"]
            if (
                old != dest
                and excess > 0
                and need > 0
                and abs(excess - a) + abs(need - a) < excess + need
            ):
                line["unit"] = dest
                actual[dest] += a
                actual[old] -= a
        refine(items, units, actual, targets)
        result.append(
            dict(
                company=company,
                account=account,
                flow=flow,
                total=base,
                count=len(items),
                units=[
                    dict(
                        unit=k,
                        percent=ratios[k] * 100,
                        target=decimal_amount(t),
                        actual=actual[k],
                        difference=actual[k] - decimal_amount(t),
                    )
                    for k, t in targets.items()
                ],
            )
        )
    return result
