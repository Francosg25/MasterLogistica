"""Read-only operational analytics. Invoice lines and provision balances are separate facts."""

from datetime import date
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import Integer, String, case, cast, extract, func, literal, or_, select, union_all

from app.api import DB, Actor, owned
from app.auth import consolidated
from app.finance import finance_scope, financial_json
from app.models import Invoice, InvoiceLine, Provision, ReconciliationLog, Shipment, Supplier
from app.models import ReconciliationAllocation as Allocation
from app.references import EXCEL_OPERATIONS, OPERATIONS, canonical_operation

router = APIRouter(prefix="/api/v1/analytics", tags=["Analytics"])
UNASSIGNED = "__unassigned__"
FINANCE_ROLES = {"FINANCE", "MANAGER", "SUPER_ADMIN"}
ZERO = Decimal("0")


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


def operations(session, user, start, stop, unit, operation, scope, company):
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
    return grouped(
        session,
        facts.cte("operation_facts"),
        ("month", "business_unit", "operation", "status"),
        [func.count().label("operations")],
    )


def invoice_groups(session, start, end, currency, unit, operation, scope, company):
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
            unit.label("business_unit"),
            operation.label("operation"),
            month_key(Invoice.accounting_period).label("month"),
            Supplier.legal_name.label("supplier"),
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
    facts = (
        select(selected, func.coalesce(allocations.c.amount, 0).label("applied"))
        .outerjoin(allocations, allocations.c.invoice_line_id == selected.c.line_id)
        .cte("invoice_facts")
    )
    return grouped(
        session,
        facts,
        ("month", "business_unit", "operation", "concept", "supplier"),
        [
            func.count(facts.c.invoice_id.distinct()).label("invoices"),
            func.sum(facts.c.billed).label("billed"),
            func.sum(facts.c.applied).label("applied"),
        ],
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
    currency: Literal["USD", "MXN"] = "USD",
    business_unit: Annotated[str, Query(max_length=32)] = "",
    operation_code: Annotated[str, Query(max_length=100)] = "",
    company: Literal["", "MXG", "MXT"] = "",
):
    with_invoices = user.role in FINANCE_ROLES
    if from_month is None and to_month is None:
        to_month = latest_month(session, user, with_invoices)
        from_month = move_month(to_month, -5)
    if (
        not from_month
        or not to_month
        or from_month.day != 1
        or to_month.day != 1
        or from_month > to_month
        or from_month.year < 1900
        or to_month.year > 9998
        or (to_month.year - from_month.year) * 12 + to_month.month - from_month.month >= 12
    ):
        raise HTTPException(422, "Selecciona un periodo de hasta 12 meses consecutivos.")
    unit, operation = dimensions()
    scope = []
    if business_unit:
        scope.append(
            unit == (UNASSIGNED if business_unit == UNASSIGNED else business_unit.strip().upper())
        )
    if operation_code:
        key = canonical_operation(operation_code)
        if key != UNASSIGNED and key not in OPERATIONS:
            raise HTTPException(422, "Selecciona un tipo de operación del catálogo.")
        scope.append(operation == key)
    stop = move_month(to_month, 1)
    operational = operations(session, user, from_month, stop, unit, operation, scope, company)
    financial = (
        invoice_groups(session, from_month, to_month, currency, unit, operation, scope, company)
        if with_invoices
        else {}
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
    for kind in ("business_unit", "operation", "concept", "supplier", "status"):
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
            "provisions": provision_balance(session, user, to_month, currency, scope, company),
            "trend": trend,
            "breakdowns": detail,
        }
    )
