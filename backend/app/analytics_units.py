"""Read-only BU allocation. Never persist or change a reference or ledger amount."""

import json
import re

from sqlalchemy import (
    BigInteger,
    Integer,
    Numeric,
    String,
    case,
    cast,
    column,
    func,
    literal,
    select,
    type_coerce,
)
from sqlalchemy.dialects.postgresql import JSONB

from app.storage_types import ExactNumeric, QueryText

UNASSIGNED = "__unassigned__"
# Recognize explicit contiguous lists, including historical references and
# separators used in the masters. Unknown M codes are retained in analytics
# (the reference detector separately checks the approved catalog).
BU = r"M[0-9]{2}"
GROUP = re.compile(rf"(?<![A-Z0-9])({BU}(?:[-/,]{BU})+)(?![A-Z0-9])")
TOKEN = re.compile(rf"(?<![A-Z0-9]){BU}(?![A-Z0-9])")


def compact(value):
    return re.sub(r"\s+", "", (value or "").upper())


def metric_units(stored, *references):
    """Explicit reference lists take precedence over a single stored BU/M00."""
    for value in (*references, stored):
        if group := GROUP.search(compact(value)):
            return sorted(set(TOKEN.findall(group[1])))
    if stored and stored != UNASSIGNED:
        return [stored]
    for reference in references:
        candidates = set(TOKEN.findall(compact(reference)))
        if len(candidates) == 1:
            return sorted(candidates)
    return [UNASSIGNED]


def membership_table(session, rows, name):
    """One JSON bind, not one SQL parameter per row (SQL Server has a 2100 limit)."""
    dialect = session.get_bind().dialect.name
    if dialect == "postgresql":
        source = func.jsonb_array_elements(literal(rows, type_=JSONB)).table_valued(
            column("value", JSONB)
        )

        def value(i):
            return source.c.value[i].as_string()
    else:
        payload = literal(json.dumps(rows, separators=(",", ":")), type_=QueryText)
        if dialect == "mssql":
            source = func.OPENJSON(payload).table_valued("value")

            def value(i):
                return func.JSON_VALUE(source.c.value, f"$[{i}]")
        else:
            source = func.json_each(payload).table_valued("value")

            def value(i):
                return func.json_extract(source.c.value, f"$[{i}]")

    return (
        select(
            cast(value(0), String(36)).label("fact_id"),
            cast(value(1), String(32)).label("unit"),
            cast(value(2), Integer).label("position"),
            cast(value(3), Integer).label("parts"),
        )
        .select_from(source)
        .cte(name)
    )


def expand_units(session, facts, identity, references, name):
    """Expand only rows with an explicit BU override, not the full ledger.

    Read just the identifiers and reference classification, not monetary facts.
    The resulting compact map is joined in SQL; totals, filters and paging remain
    database operations. Each source fact has one or more disjoint BU slices.
    """
    key = facts.c[identity]
    dialect = session.get_bind().dialect.name
    rows = []
    for row in session.execute(
        select(key, facts.c.business_unit, *(facts.c[ref] for ref in references))
    ):
        fact_id, stored, *raw = row
        units = metric_units(stored, *raw)
        if units == [stored]:
            continue
        ident = fact_id.hex if dialect == "sqlite" else str(fact_id)
        rows.extend([ident, unit, i, len(units)] for i, unit in enumerate(units))
    columns = [c for c in facts.c if c.key != "business_unit"]
    if not rows:
        return select(
            *columns,
            facts.c.business_unit,
            literal(0).label("bu_position"),
            literal(1).label("bu_parts"),
        ).cte(name)
    mapping = membership_table(session, rows, name + "_mapping")
    return (
        select(
            *columns,
            func.coalesce(mapping.c.unit, facts.c.business_unit).label("business_unit"),
            func.coalesce(mapping.c.position, 0).label("bu_position"),
            func.coalesce(mapping.c.parts, 1).label("bu_parts"),
        )
        .select_from(
            facts.outerjoin(mapping, func.lower(cast(key, String(36))) == mapping.c.fact_id)
        )
        .cte(name)
    )


def split_money(session, amount, position, parts):
    """Split in exact 1/10000 currency units, giving remainders to sorted BUs.

    All source money here is nonnegative; per-line amounts fit in a signed
    64-bit integer at ledger precision. Never use floating-point division in
    SQLite, where money is already represented as scaled integers.
    """
    sqlite = session.get_bind().dialect.name == "sqlite"
    scaled = cast(amount if sqlite else amount * literal(10000), BigInteger)
    quotient = scaled.op("/")(cast(parts, BigInteger))
    share = quotient + case((position < scaled % parts, 1), else_=0)
    if sqlite:
        return type_coerce(share, ExactNumeric(28, 4))
    return cast(cast(share, Numeric(28, 4)) / literal(10000), Numeric(28, 4))
