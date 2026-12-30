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
    Numeric,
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

from app.analytics_units import UNASSIGNED, expand_units, split_money
from app.api import DB, Actor, owned
from app.auth import consolidated
from app.finance import (
    INVOICE_AMOUNTS,
    ColumnQuery,
    Currency,
    FinanceListQuery,
    InvoiceColumn,
    InvoiceSort,
    finance_reader,
    finance_scope,
    financial_json,
    invoice_amount_value,
    invoice_column_matches,
    invoice_column_options,
    invoice_column_value,
    invoice_line_reference,
    invoice_order,
    invoice_snapshot,
    registered_invoice_reference,
    reporting_supplier,
)
from app.models import (
    Invoice,
    InvoiceLine,
    InvoiceLineAccount,
    Provision,
    ReconciliationLog,
    Shipment,
    Supplier,
)
from app.models import ReconciliationAllocation as Allocation
from app.references import EXCEL_OPERATIONS, OPERATIONS, canonical_operation
from app.storage_types import QueryText

router = APIRouter(prefix="/api/v1/analytics", tags=["Analytics"])
FINANCE_ROLES = {"FINANCE", "MANAGER", "SUPER_ADMIN"}
ZERO = Decimal("0")
InvoiceBreakdown = Literal[
    "reference",
    "business_unit",
    "operation",
    "concept",
    "supplier",
    "status",
    "direction",
    "account",
]
BusinessUnitValues = list[Annotated[str, Field(max_length=32)]]
OperationCodeValues = list[Annotated[str, Field(max_length=100)]]
BusinessUnits = Annotated[BusinessUnitValues | None, Query(max_length=50)]
OperationCodes = Annotated[OperationCodeValues | None, Query(max_length=50)]
ReferenceSearch = Annotated[str, Query(max_length=200)]
AnalyticsInvoiceColumn = Literal[
    InvoiceColumn, "business_unit", "operation_code", "shipment_status", "direction", "account_code"
]
ANALYTICS_LINE_COLUMNS = {
    "reference": "reference",
    "business_unit": "business_unit",
    "operation_code": "operation",
    "charge_code": "concept",
    "supplier_name": "supplier",
    "shipment_status": "status",
    "direction": "direction",
    "account_code": "account",
}


class AnalyticsInvoiceQuery(FinanceListQuery):
    from_month: date
    to_month: date
    currency: Currency | Literal[""] = "USD"
    business_unit: BusinessUnitValues | None = Field(default=None, max_length=50)
    operation_code: OperationCodeValues | None = Field(default=None, max_length=50)
    company: Literal["", "MXG", "MXT"] = ""
    reference: str = Field(default="", max_length=200)
    category: InvoiceBreakdown | None = None
    category_key: str = Field(default="", max_length=250)
    sort_by: InvoiceSort = "net_amount"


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


def direction_dimension(operation):
    return case(
        {
            code: {"I": "INBOUND", "O": "OUTBOUND"}.get(direction, UNASSIGNED)
            for code, (_, _, direction) in OPERATIONS.items()
        },
        value=operation,
        else_=UNASSIGNED,
    )


def operations(session, user, start, stop, unit, operation, scope, company, reference, units):
    facts = owned(
        select(
            Shipment.id.label("shipment_id"),
            Shipment.reference_raw.label("master_reference"),
            unit.label("business_unit"),
            operation.label("operation"),
            direction_dimension(operation).label("direction"),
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
    groups = ("month", "business_unit", "operation", "status", "direction")
    if reference:
        facts = facts.add_columns(func.trim(Shipment.reference_raw).label("reference"))
        groups += ("reference",)
    expanded = expand_units(
        session,
        facts.cte("operation_source"),
        "shipment_id",
        ("master_reference",),
        "operation_units",
    )
    selected = (
        select(expanded)
        .where(*master_filters(expanded.c.business_unit, None, units, None))
        .cte("operation_facts")
    )
    return grouped(
        session,
        selected,
        groups,
        [func.count(selected.c.shipment_id.distinct()).label("operations")],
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
            Shipment.reference_raw.label("master_reference"),
            registered_invoice_reference().label("invoice_reference"),
            unit.label("business_unit"),
            operation.label("operation"),
            direction_dimension(operation).label("direction"),
            func.coalesce(InvoiceLineAccount.account_code, UNASSIGNED).label("account"),
            month_key(Invoice.accounting_period).label("month"),
            func.coalesce(func.nullif(reporting_supplier(), ""), UNASSIGNED).label("supplier"),
            func.coalesce(func.nullif(Shipment.status, ""), UNASSIGNED).label("status"),
            case(
                (InvoiceLine.charge_code == "OTHER", "OTROS"),
                else_=func.coalesce(func.nullif(InvoiceLine.charge_code, ""), UNASSIGNED),
            ).label("concept"),
            InvoiceLine.net_amount.label("billed"),
        )
        .select_from(InvoiceLine)
        .join(Invoice, InvoiceLine.invoice_id == Invoice.id)
        .outerjoin(InvoiceLineAccount, InvoiceLineAccount.invoice_line_id == InvoiceLine.id)
        .outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(
            Invoice.accounting_period.between(start, end),
            Invoice.status != "REJECTED",
            or_(Invoice.status != "CANCELLED", cancelled_in > end.isoformat()),
            *scope,
        )
    )
    if currency:
        lines = lines.where(Invoice.currency == currency)
    if company:
        lines = lines.where(Invoice.company_code == company)
    if reference:
        lines = lines.where(line_reference.icontains(reference, autoescape=True))
    return lines


def allocate_invoice_lines(session, lines, unit_filters, expose_unit=False):
    expanded = expand_units(
        session,
        lines.cte("invoice_source"),
        "line_id",
        ("invoice_reference", "master_reference"),
        "invoice_units",
    )
    selected = select(
        *(column for column in expanded.c if column.key != "billed"),
        split_money(session, expanded.c.billed, expanded.c.bu_position, expanded.c.bu_parts).label(
            "billed"
        ),
    )
    for values in unit_filters:
        selected = selected.where(*master_filters(expanded.c.business_unit, None, values, None))
    if expose_unit:
        selected = selected.add_columns(expanded.c.business_unit.label("filter_value"))
    return selected.cte("selected_invoice_lines")


def invoice_facts(session, selected, end):
    selected_ids = select(selected.c.line_id).distinct().subquery()
    allocations = (
        select(
            Allocation.invoice_line_id,
            func.sum(Allocation.invoice_allocated_amount).label("amount"),
        )
        .join(selected_ids, selected_ids.c.line_id == Allocation.invoice_line_id)
        .where(Allocation.period_month <= end)
        .group_by(Allocation.invoice_line_id)
        .subquery()
    )
    return (
        select(
            selected,
            split_money(
                session,
                func.coalesce(allocations.c.amount, 0),
                selected.c.bu_position,
                selected.c.bu_parts,
            ).label("applied"),
        )
        .outerjoin(allocations, allocations.c.invoice_line_id == selected.c.line_id)
        .cte("invoice_facts")
    )


def provision_balance(session, user, end, currency, scope, company, units):
    unit, _ = dimensions()
    selected = finance_scope(
        select(
            Provision.id,
            Provision.total_amount.label("total"),
            unit.label("business_unit"),
            Shipment.reference_raw.label("master_reference"),
        )
        .join(Shipment)
        .where(
            Provision.currency == currency,
            Provision.month_accrued <= end,
            Provision.status != "DRAFT",
            *scope,
            or_(
                Provision.status != "CANCELLED",
                (Provision.terminal_period > end) & Provision.approved_at.is_not(None),
            ),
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
    if units:
        balances = (
            select(eligible, balance.label("balance"), used.label("used"))
            .outerjoin(released, released.c.provision_id == eligible.c.id)
            .cte("provision_balances")
        )
        expanded = expand_units(session, balances, "id", ("master_reference",), "provision_units")
        positive = expanded.c.balance > 0
        share = split_money(
            session,
            case((positive, expanded.c.balance), else_=literal(0)),
            expanded.c.bu_position,
            expanded.c.bu_parts,
        )
        return dict(
            session.execute(
                select(
                    func.coalesce(func.sum(share), 0).label("balance"),
                    func.count(case((positive, expanded.c.id)).distinct()).label("live"),
                    func.count(
                        case((positive & (expanded.c.used > 0), expanded.c.id)).distinct()
                    ).label("partial"),
                    func.count(case((~positive, expanded.c.id)).distinct()).label("settled"),
                ).where(*master_filters(expanded.c.business_unit, None, units, None))
            )
            .mappings()
            .one()
        )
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
        to_month = date.today().replace(day=1)
        from_month = to_month.replace(month=1)
    if not from_month or not to_month:
        raise HTTPException(422, "Selecciona un periodo de hasta 12 meses consecutivos.")
    check_period(from_month, to_month)
    unit, operation = dimensions()
    scope = master_filters(unit, operation, None, operation_code)
    reference = reference.strip()
    shipment_scope = (
        [*scope, Shipment.reference_raw.icontains(reference, autoescape=True)]
        if reference
        else scope
    )
    stop = move_month(to_month, 1)
    operational = operations(
        session,
        user,
        from_month,
        stop,
        unit,
        operation,
        shipment_scope,
        company,
        reference,
        business_unit,
    )
    financial = {}
    if with_invoices:
        lines = selected_invoice_lines(
            from_month, to_month, currency, unit, operation, scope, company, reference
        )
        facts = invoice_facts(
            session, allocate_invoice_lines(session, lines, [business_unit]), to_month
        )
        financial = grouped(
            session,
            facts,
            (
                "month",
                "business_unit",
                "operation",
                "concept",
                "supplier",
                "status",
                "reference",
                "direction",
                "account",
            ),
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
    for kind in (
        "business_unit",
        "operation",
        "concept",
        "supplier",
        "status",
        "reference",
        "direction",
        "account",
    ):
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
                session, user, to_month, currency, shipment_scope, company, business_unit
            ),
            "trend": trend,
            "breakdowns": detail,
        }
    )


@router.get("/invoices")
def analytics_invoices(
    session: DB,
    user: Actor,
    query: Annotated[AnalyticsInvoiceQuery, Query()],
):
    finance_reader(user)
    return analytics_invoice_page(session, query, ColumnQuery[AnalyticsInvoiceColumn]())


@router.post("/invoices/query")
def analytics_invoices_by_column(
    session: DB,
    user: Actor,
    query: Annotated[AnalyticsInvoiceQuery, Query()],
    columns: ColumnQuery[AnalyticsInvoiceColumn],
):
    finance_reader(user)
    return analytics_invoice_page(session, query, columns)


def analytics_column_value(session, lines, key):
    if column := ANALYTICS_LINE_COLUMNS.get(key):
        return func.coalesce(cast(lines.selected_columns[column], QueryText), "")
    return invoice_column_value(session, key)


def analytics_invoice_page(session, query, columns):
    check_period(query.from_month, query.to_month)
    if bool(query.category) != bool(query.category_key):
        raise HTTPException(422, "Selecciona una categoría y un valor del desglose.")
    unit, operation = dimensions()
    scope = master_filters(unit, operation, None, query.operation_code)
    unit_filters = [query.business_unit]
    lines = selected_invoice_lines(
        query.from_month,
        query.to_month,
        query.currency,
        unit,
        operation,
        scope,
        query.company or query.company_code,
        query.reference.strip(),
    )
    if query.category == "business_unit":
        unit_filters.append([query.category_key])
    elif query.category:
        lines = lines.where(lines.selected_columns[query.category] == query.category_key)
    if query.status:
        lines = lines.where(Invoice.status == query.status)
    if query.supplier_id:
        lines = lines.where(Invoice.supplier_id == query.supplier_id)
    if query.charge_code:
        lines = lines.where(InvoiceLine.charge_code == query.charge_code)
    if term := query.q.strip():
        lines = lines.where(
            or_(
                Invoice.invoice_number_raw.icontains(term, autoescape=True),
                Supplier.legal_name.icontains(term, autoescape=True),
                invoice_line_reference().icontains(term, autoescape=True),
            )
        )
    key = columns.values_for
    amount_filters = {}
    for field, values in columns.filters.items():
        if not values or field == key:
            continue
        if field == "business_unit":
            unit_filters.append(values)
        elif field in INVOICE_AMOUNTS:
            amount_filters[field] = values
        else:
            value = analytics_column_value(session, lines, field)
            lines = lines.where(invoice_column_matches(session, value, values))
    if key and key not in INVOICE_AMOUNTS and key != "business_unit":
        lines = lines.add_columns(analytics_column_value(session, lines, key).label("filter_value"))
    selected = allocate_invoice_lines(
        session, lines, unit_filters, expose_unit=key == "business_unit"
    )
    if key and key not in INVOICE_AMOUNTS and not amount_filters:
        return invoice_column_options(session, select(selected.c.filter_value), key)

    subtotals, amounts = invoice_selection_totals(session, selected, query.to_month)
    matches = [
        invoice_column_matches(session, invoice_amount_value(session, amounts[field]), values)
        for field, values in amount_filters.items()
    ]
    if key:
        if key in INVOICE_AMOUNTS:
            options = select(invoice_amount_value(session, amounts[key])).where(*matches)
        else:
            options = select(selected.c.filter_value).where(
                selected.c.invoice_id.in_(select(subtotals.c.invoice_id).where(*matches))
            )
        return invoice_column_options(session, options, key)

    count = (
        select(func.count()).select_from(subtotals).where(*matches)
        if matches
        else select(func.count(selected.c.invoice_id.distinct()))
    )
    total = session.scalar(count)
    if not total:
        return dict(items=[], total=0, limit=query.limit, offset=query.offset)
    order = (
        amounts[query.sort_by]
        if query.sort_by in amounts
        else invoice_order(session, query.sort_by)
    )
    rows = session.execute(
        select(Invoice, subtotals.c.net_amount, subtotals.c.applied_amount, subtotals.c.line_ids)
        .join(subtotals, Invoice.id == subtotals.c.invoice_id)
        .where(*matches)
        .order_by(order.asc() if query.sort_direction == "asc" else order.desc(), Invoice.id)
        .limit(query.limit)
        .offset(query.offset)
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
    return financial_json(dict(items=items, total=total, limit=query.limit, offset=query.offset))


def invoice_selection_totals(session, selected, end):
    facts = invoice_facts(session, selected, end)
    # One line ID per actual invoice line, even if several BU slices were selected.
    lines = (
        select(
            facts.c.invoice_id,
            facts.c.line_id,
            func.sum(facts.c.billed).label("billed"),
            func.sum(facts.c.applied).label("applied"),
        )
        .group_by(facts.c.invoice_id, facts.c.line_id)
        .subquery()
    )
    subtotals = (
        select(
            lines.c.invoice_id,
            func.sum(lines.c.billed).label("net_amount"),
            func.sum(lines.c.applied).label("applied_amount"),
            func.aggregate_strings(cast(lines.c.line_id, QueryText), ",").label("line_ids"),
        )
        .group_by(lines.c.invoice_id)
        .subquery()
    )
    net, applied = subtotals.c.net_amount, subtotals.c.applied_amount
    if session.get_bind().dialect.name == "sqlite":
        # Per-invoice subtotals fit in the scaled integer range. The exact SUM returns text.
        net, applied = cast(net, BigInteger), cast(applied, BigInteger)
    elif session.get_bind().dialect.name == "mssql":
        net, applied = cast(net, Numeric(28, 4)), cast(applied, Numeric(28, 4))
    return subtotals, {
        "net_amount": net,
        "applied_amount": applied,
        "pending_amount": case((net > applied, net - applied), else_=0),
    }
