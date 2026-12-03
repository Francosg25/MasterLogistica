"""Read-only operational analytics. Invoice lines and provision balances are separate facts."""

from datetime import date
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import Field
from sqlalchemy import (
    BigInteger,
    Integer,
    String,
    case,
    cast,
    extract,
    func,
    literal,
    or_,
    select,
    union_all,
)

from app.api import DB, Actor, Limit, Offset, owned
from app.auth import consolidated
from app.finance import (
    Currency,
    InvoiceSort,
    SortDirection,
    finance_reader,
    finance_scope,
    financial_json,
    invoice_line_reference,
    invoice_order,
    invoice_snapshot,
)
from app.models import Invoice, InvoiceLine, Provision, ReconciliationLog, Shipment, Supplier
from app.models import ReconciliationAllocation as Allocation
from app.references import EXCEL_OPERATIONS, OPERATIONS, canonical_operation

router = APIRouter(prefix="/api/v1/analytics", tags=["Analytics"])
UNASSIGNED = "__unassigned__"
FINANCE_ROLES = {"FINANCE", "MANAGER", "SUPER_ADMIN"}
ZERO = Decimal("0")
InvoiceBreakdown = Literal[
    "reference", "business_unit", "operation", "concept", "supplier", "status"
]
BusinessUnits = Annotated[list[Annotated[str, Field(max_length=32)]] | None, Query(max_length=50)]
OperationCodes = Annotated[list[Annotated[str, Field(max_length=100)]] | None, Query(max_length=50)]
ReferenceSearch = Annotated[str, Query(max_length=200)]


def move_month(month: date, offset: int) -> date:
    year, index = divmod(month.year * 12 + month.month - 1 + offset, 12)
    return date(year, index + 1, 1)


def dimensions():
    unit = func.coalesce(func.nullif(func.upper(func.trim(Shipment.business_unit)), ""), UNASSIGNED)
    code = func.upper(func.replace(func.replace(Shipment.operation_code, " ", ""), "\t", ""))
    operation = case(
        {**{key: key for key in OPERATIONS}, **EXCEL_OPERATIONS}, value=code, else_=UNASSIGNED
    )
    return unit, operation


def master_filters(unit, operation, business_units, operation_codes):
    def filter_values(values, normalize):
        return {
            UNASSIGNED if value.lower() in (UNASSIGNED, "unassigned") else normalize(value)
            for item in values or []
            if (value := item.strip())
        }

    units = filter_values(business_units, str.upper)
    codes = filter_values(operation_codes, canonical_operation)
    if codes.difference(OPERATIONS, {UNASSIGNED}):
        raise HTTPException(422, "Selecciona un tipo de operación del catálogo.")
    scope = []
    if units:
        scope.append(unit.in_(sorted(units)))
    if codes:
        scope.append(operation.in_(sorted(codes)))
    return scope


def check_period(start: date, end: date):
    if (
        start.day != 1
        or end.day != 1
        or start > end
        or start.year < 1900
        or end.year > 9998
        or (end.year - start.year) * 12 + end.month - start.month >= 12
    ):
        raise HTTPException(422, "Selecciona un periodo de hasta 12 meses consecutivos.")


def month_key(column):
    return cast(cast(extract("year", column) * 100 + extract("month", column), Integer), String)


def grouped(session, facts, by, measures):
    """Group a shared fact set in SQL, without shipping individual records to the client."""
    queries = [
        select(literal("total").label("kind"), literal("").label("key"), *measures).select_from(
            facts
        )
    ]
    for key in by:
        column = facts.c[key]
        queries.append(select(literal(key), column, *measures).group_by(column))
    result = {key: {} for key in ("total", *by)}
    for row in session.execute(union_all(*queries)).mappings():
        result[row["kind"]][row["key"]] = {
            key: value if value is not None else ZERO
            for key, value in row.items()
            if key not in ("kind", "key")
        }
    return result


def latest_month(session, user, with_invoices):
    last = [
        session.scalar(
            owned(select(func.max(Shipment.ship_date)).where(Shipment.status != "CANCELLED"), user)
        ),
        session.scalar(
            finance_scope(
                select(func.max(Provision.month_accrued))
                .join(Shipment)
                .where(Provision.status.not_in(["DRAFT", "CANCELLED"])),
                user,
            )
        ),
    ]
    if with_invoices:
        last.append(
            session.scalar(
                select(func.max(Invoice.accounting_period)).where(
                    Invoice.status.not_in(["REJECTED", "CANCELLED"])
                )
            )
        )
    return max((value for value in last if value is not None), default=date.today()).replace(day=1)


def operations(session, user, start, stop, unit, operation, scope, company, reference):
    facts = owned(
        select(
            unit.label("business_unit"),
            operation.label("operation"),
            Shipment.status.label("status"),
            month_key(Shipment.ship_date).label("month"),
        ).where(
            Shipment.ship_date >= start,
            Shipment.ship_date < stop,
            Shipment.status != "CANCELLED",
            *scope,
        ),
        user,
    )
    if company:
        facts = facts.where(Shipment.company_code == company)
    groups = ("month", "business_unit", "operation", "status")
    if reference:
        facts = facts.add_columns(func.trim(Shipment.reference_raw).label("reference"))
        groups += ("reference",)
    return grouped(
        session,
        facts.cte("operation_facts"),
        groups,
        [func.count().label("operations")],
    )


def selected_invoice_lines(start, end, currency, unit, operation, scope, company, reference):
    line_reference = invoice_line_reference()
    cancelled_in = (
        select(func.min(ReconciliationLog.after_values["period_month"].as_string()))
        .where(
            ReconciliationLog.invoice_id == Invoice.id,
            ReconciliationLog.event_type == "INVOICE_CANCELLED",
        )
        .correlate(Invoice)
        .scalar_subquery()
    )
    lines = (
        select(
            InvoiceLine.id.label("line_id"),
            Invoice.id.label("invoice_id"),
            func.coalesce(line_reference, UNASSIGNED).label("reference"),
            unit.label("business_unit"),
            operation.label("operation"),
            month_key(Invoice.accounting_period).label("month"),
            func.coalesce(func.nullif(Supplier.legal_name, ""), UNASSIGNED).label("supplier"),
            func.coalesce(func.nullif(Shipment.status, ""), UNASSIGNED).label("status"),
            case(
                (InvoiceLine.charge_code == "OTHER", "OTROS"),
                else_=func.coalesce(func.nullif(InvoiceLine.charge_code, ""), UNASSIGNED),
            ).label("concept"),
            InvoiceLine.net_amount.label("billed"),
        )
        .select_from(InvoiceLine)
        .join(Invoice, InvoiceLine.invoice_id == Invoice.id)
        .outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(
            Invoice.accounting_period.between(start, end),
            Invoice.currency == currency,
            Invoice.status != "REJECTED",
            or_(Invoice.status != "CANCELLED", cancelled_in > end.isoformat()),
            *scope,
        )
    )
    if company:
        lines = lines.where(Invoice.company_code == company)
    if reference:
        lines = lines.where(line_reference.icontains(reference, autoescape=True))
    return lines


def invoice_facts(lines, end):
    selected = lines.cte("selected_invoice_lines")
    allocations = (
        select(
            Allocation.invoice_line_id,
            func.sum(Allocation.invoice_allocated_amount).label("amount"),
        )
        .join(selected, selected.c.line_id == Allocation.invoice_line_id)
        .where(Allocation.period_month <= end)
        .group_by(Allocation.invoice_line_id)
        .subquery()
    )
    return (
        select(selected, func.coalesce(allocations.c.amount, 0).label("applied"))
        .outerjoin(allocations, allocations.c.invoice_line_id == selected.c.line_id)
        .cte("invoice_facts")
    )


def provision_balance(session, user, end, currency, scope, company):
    selected = finance_scope(
        select(Provision.id, Provision.total_amount.label("total"))
        .join(Shipment)
        .where(
            Provision.currency == currency,
            Provision.month_accrued <= end,
            Provision.status != "DRAFT",
            *scope,
            or_(Provision.status != "CANCELLED", Provision.terminal_period > end),
        ),
        user,
    )
    if company:
        selected = selected.where(Shipment.company_code == company)
    eligible = selected.cte("selected_provisions")
    released = (
        select(
            Allocation.provision_id, func.sum(Allocation.provision_release_amount).label("amount")
        )
        .join(eligible, eligible.c.id == Allocation.provision_id)
        .where(Allocation.period_month <= end)
        .group_by(Allocation.provision_id)
        .subquery()
    )
    used = func.coalesce(released.c.amount, 0)
    balance = eligible.c.total - used
    # SQLite uses floating point for Numeric expressions. Round to the ledger's
    # four decimals before classifying a fully applied provision on either engine.
    remaining = func.round(balance, 4)
    return dict(
        session.execute(
            select(
                func.coalesce(func.sum(case((remaining > 0, balance), else_=ZERO)), 0).label(
                    "balance"
                ),
                func.count(case((remaining > 0, 1))).label("live"),
                func.count(case(((remaining > 0) & (used > 0), 1))).label("partial"),
                func.count(case((remaining <= 0, 1))).label("settled"),
            )
            .select_from(eligible)
            .outerjoin(released, released.c.provision_id == eligible.c.id)
        )
        .mappings()
        .one()
    )


@router.get("/overview")
def analytics_overview(
    session: DB,
    user: Actor,
    from_month: date | None = None,
    to_month: date | None = None,
    currency: Currency = "USD",
    business_unit: BusinessUnits = None,
    operation_code: OperationCodes = None,
    company: Literal["", "MXG", "MXT"] = "",
    reference: ReferenceSearch = "",
):
    with_invoices = user.role in FINANCE_ROLES
    if from_month is None and to_month is None:
        to_month = latest_month(session, user, with_invoices)
        from_month = move_month(to_month, -5)
    if not from_month or not to_month:
        raise HTTPException(422, "Selecciona un periodo de hasta 12 meses consecutivos.")
    check_period(from_month, to_month)
    unit, operation = dimensions()
    scope = master_filters(unit, operation, business_unit, operation_code)
    reference = reference.strip()
    shipment_scope = (
        [*scope, Shipment.reference_raw.icontains(reference, autoescape=True)]
        if reference
        else scope
    )
    stop = move_month(to_month, 1)
    operational = operations(
        session, user, from_month, stop, unit, operation, shipment_scope, company, reference
    )
    financial = {}
    if with_invoices:
        lines = selected_invoice_lines(
            from_month, to_month, currency, unit, operation, scope, company, reference
        )
        facts = invoice_facts(lines, to_month)
        financial = grouped(
            session,
            facts,
            ("month", "business_unit", "operation", "concept", "supplier", "status", "reference"),
            [
                func.count(facts.c.invoice_id.distinct()).label("invoices"),
                func.sum(facts.c.billed).label("billed"),
                func.sum(facts.c.applied).label("applied"),
            ],
        )

    def line(kind, key):
        volume = operational.get(kind, {}).get(key, {}).get("operations", 0)
        billing = financial.get(kind, {}).get(key)
        if not with_invoices:
            return {"key": key, "operations": volume, "billing": None}
        return {
            "key": key,
            "operations": volume,
            "billing": dict(billing or {"billed": ZERO, "applied": ZERO, "invoices": 0}),
        }

    detail = {}
    for kind in ("business_unit", "operation", "concept", "supplier", "status", "reference"):
        keys = operational.get(kind, {}).keys() | financial.get(kind, {}).keys()
        detail[kind] = [line(kind, key) for key in sorted(keys)]

    trend = []
    month = from_month
    while month <= to_month:
        trend.append(
            {
                **line("month", str(month.year * 100 + month.month)),
                "key": month.strftime("%Y-%m"),
            }
        )
        month = move_month(month, 1)

    return financial_json(
        {
            "from_month": from_month,
            "to_month": to_month,
            "currency": currency,
            "operations_scope": "all" if consolidated(user) else "own",
            "provisions_scope": "all" if with_invoices else "own",
            "summary": line("total", ""),
            "provisions": provision_balance(
                session, user, to_month, currency, shipment_scope, company
            ),
            "trend": trend,
            "breakdowns": detail,
        }
    )


@router.get("/invoices")
def analytics_invoices(
    session: DB,
    user: Actor,
    from_month: date,
    to_month: date,
    currency: Currency = "USD",
    business_unit: BusinessUnits = None,
    operation_code: OperationCodes = None,
    company: Literal["", "MXG", "MXT"] = "",
    reference: ReferenceSearch = "",
    category: InvoiceBreakdown | None = None,
    category_key: Annotated[str, Query(max_length=250)] = "",
    sort_by: InvoiceSort = "net_amount",
    sort_direction: SortDirection = "desc",
    limit: Limit = 20,
    offset: Offset = 0,
):
    finance_reader(user)
    check_period(from_month, to_month)
    if bool(category) != bool(category_key):
        raise HTTPException(422, "Selecciona una categoría y un valor del desglose.")
    unit, operation = dimensions()
    scope = master_filters(unit, operation, business_unit, operation_code)
    lines = selected_invoice_lines(
        from_month, to_month, currency, unit, operation, scope, company, reference.strip()
    )
    if category:
        lines = lines.where(lines.selected_columns[category] == category_key)
    selected = lines.subquery()
    total = session.scalar(select(func.count(selected.c.invoice_id.distinct())))
    if not total:
        return dict(items=[], total=0, limit=limit, offset=offset)

    facts = invoice_facts(lines, to_month)
    subtotals = (
        select(
            facts.c.invoice_id,
            func.sum(facts.c.billed).label("net_amount"),
            func.sum(facts.c.applied).label("applied_amount"),
            func.aggregate_strings(cast(facts.c.line_id, String), ",").label("line_ids"),
        )
        .group_by(facts.c.invoice_id)
        .subquery()
    )
    net, applied = subtotals.c.net_amount, subtotals.c.applied_amount
    if session.get_bind().dialect.name == "sqlite":
        # Per-invoice subtotals fit in the scaled integer range. The exact SUM returns text.
        net, applied = cast(net, BigInteger), cast(applied, BigInteger)
    if sort_by == "pending_amount":
        order = case((net > applied, net - applied), else_=0)
    elif sort_by in ("net_amount", "applied_amount"):
        order = net if sort_by == "net_amount" else applied
    else:
        order = invoice_order(session, sort_by)
    rows = session.execute(
        select(Invoice, subtotals.c.net_amount, subtotals.c.applied_amount, subtotals.c.line_ids)
        .join(subtotals, Invoice.id == subtotals.c.invoice_id)
        .order_by(order.asc() if sort_direction == "asc" else order.desc(), Invoice.id)
        .limit(limit)
        .offset(offset)
    ).all()
    items = [
        {
            **invoice_snapshot(session, invoice),
            "selection": {
                "net_amount": billed,
                "applied_amount": allocated,
                "pending_amount": max(billed - allocated, ZERO),
                "line_ids": [UUID(line_id) for line_id in line_ids.split(",")],
            },
        }
        for invoice, billed, allocated, line_ids in rows
    ]
    return financial_json(dict(items=items, total=total, limit=limit, offset=offset))
