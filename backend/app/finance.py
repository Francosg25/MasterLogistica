"""Reference-level accruals, immutable invoice movements and monthly carry-forward.

Balances are derived from the ledger, never copied into a new provision each month.
Manual amounts use net values. Consolidated imports use the full USD AMOUNT as
their allocation basis, keeping original tax and currency evidence separately.
Matching requires reference, company, supplier and charge to agree. Different
currencies require an explicitly recorded settlement exchange rate.
"""

import csv
import io
import json
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from typing import Annotated, Generic, Literal, TypeVar
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field
from sqlalchemy import BigInteger, Numeric, Uuid, case, cast, func, literal, or_, select, true
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import aliased
from sqlalchemy.orm.exc import StaleDataError
from sqlalchemy.sql.selectable import SelectBase

from app.analysts import MASTER_ANALYST_CODES
from app.api import DB, Actor, Limit, Offset, open_period, supplier_valid, version_matches
from app.auth import current_user
from app.finance_schemas import (
    CancelInvoice,
    CancelProvision,
    InvoiceCreate,
    ReconcileCommand,
    VersionCommand,
)
from app.locking import lock_rows
from app.master_layouts import layout_code, master_changes
from app.models import (
    AccountingPeriod,
    Invoice,
    InvoiceLine,
    InvoiceLineAccount,
    InvoiceLineIdentifier,
    Provision,
    ReconciliationLog,
    Shipment,
    ShipmentIdentifier,
    Supplier,
    User,
)
from app.models import (
    ReconciliationAllocation as Allocation,
)
from app.references import (
    VERSION,
    canonical_operation,
    normalize_identifier,
    normalize_reference,
    operation_matches,
)
from app.schemas import ProvisionCreate, ProvisionRead
from app.settlement_fx import FX_RULE, allocation_fx, invoice_fx, settlement_amounts
from app.sheet_rows import REMOVED, active_sheet
from app.storage_types import QueryText

router = APIRouter(prefix="/api/v1/finance", tags=["Finance"])
ZERO = Decimal("0")
RULE = "REFERENCE_NET_V1"
SortDirection = Literal["asc", "desc"]
Currency = Literal["MXN", "USD"]
InvoiceSort = Literal[
    "invoice_number", "issue_date", "net_amount", "applied_amount", "pending_amount"
]
BalanceSort = Literal[
    "reference", "provision_date", "total_amount", "released_amount", "closing_amount"
]
InvoiceColumn = Literal[
    "invoice_number",
    "supplier_name",
    "company_code",
    "reference",
    "charge_code",
    "issue_date",
    "accounting_period",
    "currency",
    "net_amount",
    "applied_amount",
    "pending_amount",
    "status",
]
BalanceColumn = Literal[
    "reference",
    "owner_name",
    "operation_code",
    "supplier_name",
    "charge_code",
    "company_code",
    "provision_date",
    "currency",
    "total_amount",
    "released_amount",
    "closing_amount",
    "status",
]
ColumnKey = TypeVar("ColumnKey", bound=str)
INVOICE_AMOUNTS = {"net_amount", "applied_amount", "pending_amount"}
INVOICE_PRIORITY = (
    Invoice.issue_date,
    Invoice.created_at,
    Invoice.invoice_number_normalized,
    Invoice.id,
)


class ColumnQuery(BaseModel, Generic[ColumnKey]):
    filters: dict[ColumnKey, list[str]] = Field(default_factory=dict)
    values_for: ColumnKey | None = None


class FinanceListQuery(BaseModel):
    limit: Limit = 20
    offset: Offset = 0
    q: str = ""
    status: str | None = None
    currency: Currency | None = None
    sort_direction: SortDirection = "desc"
    supplier_id: UUID | None = None
    company_code: str | None = None
    charge_code: str | None = None


class InvoiceListQuery(FinanceListQuery):
    month: date | None = None
    from_month: date | None = None
    to_month: date | None = None
    sort_by: InvoiceSort | None = None


class BalanceListQuery(FinanceListQuery):
    month: date
    owner_id: UUID | None = None
    operation_code: str | None = None
    sort_by: BalanceSort | None = None


def finance_writer(user=Depends(current_user)):
    if user.role not in {"FINANCE", "SUPER_ADMIN"}:
        raise HTTPException(
            403, "Solo Finanzas y Administración pueden registrar movimientos financieros"
        )
    return user


FinanceWriter = Annotated[User, Depends(finance_writer)]


def reporting_supplier():
    """Group only known aliases for analysis, never for ledger matching or supplier IDs."""
    key = func.upper(Supplier.legal_name)
    for token in (" ", ".", ",", "\u00a0"):
        key = func.replace(key, token, "")
    # SQLite's upper() only handles ASCII.
    key = func.replace(func.replace(key, "í", "I"), "Í", "I")
    return case(
        (key.in_(("DICEX", "DICEXSADECV", "DICEXLOGISTICASADECV")), "DICEX"),
        else_=Supplier.legal_name,
    )


def finance_scope(statement, user):
    if user.role in {"FINANCE", "MANAGER", "SUPER_ADMIN"}:
        return statement
    return statement.where(Shipment.owner_id == user.id)


def finance_reader(user):
    if user.role not in {"FINANCE", "MANAGER", "SUPER_ADMIN"}:
        raise HTTPException(
            403, "La consulta de facturas requiere Finanzas, Gerencia o Administración"
        )


def month_check(value):
    if value.day != 1:
        raise HTTPException(422, "Selecciona un mes contable válido")
    return value


def ensure_period(session, user, request, month):
    """Create new months with the capture, preserving existing accounting closures."""
    month_check(month)
    dialect = session.get_bind().dialect.name
    if dialect == "mssql":
        lookup = select(AccountingPeriod.period_month).where(AccountingPeriod.period_month == month)
        created = (
            session.scalar(lookup) is None
            and session.scalar(lock_rows(lookup, AccountingPeriod)) is None
        )
        if created:
            session.add(AccountingPeriod(period_month=month, status="OPEN"))
            session.flush()
    else:
        insert_row = sqlite_insert if dialect == "sqlite" else insert
        created = session.scalar(
            insert_row(AccountingPeriod)
            .values(period_month=month, status="OPEN")
            .on_conflict_do_nothing(index_elements=[AccountingPeriod.period_month])
            .returning(AccountingPeriod.period_month)
        )
    if created:
        audit_event(session, request, user, "PERIOD_CREATED", after={"period_month": month})
    return open_period(session, month)


def financial_json(value):
    return jsonable_encoder(value, custom_encoder={Decimal: str})


def audit_event(
    session,
    request,
    user,
    action,
    *,
    shipment_id=None,
    provision_id=None,
    invoice_id=None,
    allocation_id=None,
    before=None,
    after=None,
    rule_version=RULE,
):
    session.add(
        ReconciliationLog(
            id=uuid4(),
            actor_user_id=user.id,
            event_type=action,
            shipment_id=shipment_id,
            provision_id=provision_id,
            invoice_id=invoice_id,
            allocation_id=allocation_id,
            severity="GREEN",
            rule_version=rule_version,
            evidence={"actor_name": user.display_name, "actor_email": user.email},
            before_values=financial_json(before or {}),
            after_values=financial_json(after or {}),
            request_id=UUID(request.state.request_id),
        )
    )


def commit(session):
    try:
        session.commit()
    except (IntegrityError, StaleDataError):
        session.rollback()
        raise HTTPException(
            409, "Movimiento duplicado o modificado por otro usuario; actualiza los datos"
        ) from None


def released(session, provision_id):
    return session.scalar(
        select(func.coalesce(func.sum(Allocation.provision_release_amount), 0)).where(
            Allocation.provision_id == provision_id
        )
    )


def applied(session, line_id):
    return session.scalar(
        select(func.coalesce(func.sum(Allocation.invoice_allocated_amount), 0)).where(
            Allocation.invoice_line_id == line_id
        )
    )


def provision_state(total, consumed):
    if consumed >= total:
        return "CLOSED"
    return "PARTIALLY_MATCHED" if consumed > 0 else "OPEN"


def update_provision(session, provision, user, period):
    provision.status = provision_state(provision.total_amount, released(session, provision.id))
    if provision.status == "CLOSED":
        provision.terminal_at = datetime.now(UTC)
        provision.terminal_period = period
        provision.terminal_by_id = user.id
        provision.terminal_reason = "Liquidada por conciliación de facturas"
    else:
        provision.terminal_at = provision.terminal_period = None
        provision.terminal_by_id = provision.terminal_reason = None


def sql_server_values(values, value_type=None):
    column = (
        func.OPENJSON(literal(json.dumps(values), type_=QueryText)).table_valued("value").c.value
    )
    return select(column if value_type is None else cast(column, value_type))


def id_matches(session, column, ids):
    if session.get_bind().dialect.name == "mssql" and not isinstance(ids, SelectBase):
        ids = sql_server_values([str(item) for item in ids], Uuid())
    return column.in_(ids)


def lock_shipments(session, ids):
    # Same ordering for all writers; serializes approvals, matching and reversals per reference.
    return session.scalars(
        lock_rows(
            select(Shipment).where(id_matches(session, Shipment.id, ids)).order_by(Shipment.id),
            Shipment,
        )
    ).all()


def lock_invoice_for_movement(session, invoice_id):
    # Provision-triggered matching also locks the shipment before the invoice.
    shipment_ids = session.scalars(
        select(InvoiceLine.shipment_id).where(
            InvoiceLine.invoice_id == invoice_id, InvoiceLine.shipment_id.is_not(None)
        )
    ).all()
    lock_shipments(session, shipment_ids)
    row = session.scalar(
        lock_rows(select(Invoice).where(Invoice.id == invoice_id), Invoice).execution_options(
            populate_existing=True
        )
    )
    if row is None:
        raise HTTPException(404, "Factura no encontrada")
    return row


def registered_invoice_reference():
    return (
        select(func.min(func.nullif(func.trim(InvoiceLineIdentifier.raw_value), "")))
        .where(
            InvoiceLineIdentifier.invoice_line_id == InvoiceLine.id,
            InvoiceLineIdentifier.kind == "REFERENCE",
        )
        .correlate(InvoiceLine)
        .scalar_subquery()
    )


def invoice_line_reference():
    return func.coalesce(
        func.nullif(func.trim(Shipment.reference_raw), ""), registered_invoice_reference()
    )


def invoice_snapshot(session, row):
    lines = session.execute(
        select(InvoiceLine, invoice_line_reference(), InvoiceLineAccount.account_code)
        .outerjoin(InvoiceLineAccount, InvoiceLineAccount.invoice_line_id == InvoiceLine.id)
        .outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id)
        .where(InvoiceLine.invoice_id == row.id)
        .order_by(InvoiceLine.line_no)
    ).all()
    supplier = session.get(Supplier, row.supplier_id)
    items = []
    fx = invoice_fx(row)
    fx_required = False
    for line, reference, account_code in lines:
        consumed = applied(session, line.id)
        if not fx and consumed < line.net_amount and row.status not in {"CANCELLED", "REJECTED"}:
            fx_required = (
                fx_required
                or session.scalar(
                    select(Provision.id)
                    .where(
                        Provision.shipment_id == line.shipment_id,
                        Provision.supplier_id == row.supplier_id,
                        Provision.charge_code == line.charge_code,
                        Provision.currency != row.currency,
                        Provision.status.in_(["OPEN", "PARTIALLY_MATCHED"]),
                    )
                    .limit(1)
                )
                is not None
            )
        items.append(
            dict(
                id=line.id,
                reference=reference,
                shipment_id=line.shipment_id,
                charge_code=line.charge_code,
                account_code=account_code,
                net_amount=line.net_amount,
                tax_amount=line.tax_amount,
                applied_amount=consumed,
                pending_amount=ZERO if row.status == "CANCELLED" else line.net_amount - consumed,
                description=line.description,
                applications=application_details(session, line.id),
            )
        )
    return financial_json(
        dict(
            id=row.id,
            row_version=row.row_version,
            invoice_number=row.invoice_number_raw,
            supplier_id=row.supplier_id,
            supplier_name=supplier.legal_name,
            company_code=row.company_code,
            currency=row.currency,
            issue_date=row.issue_date,
            accounting_period=row.accounting_period,
            status=row.status,
            net_amount=row.net_amount,
            tax_amount=row.tax_amount,
            gross_amount=row.gross_amount,
            amount_basis=(row.source_data or {}).get("amount_basis", "NET"),
            source_data=row.source_data or {},
            fx=fx.model_dump(mode="json") if fx else None,
            fx_required=fx_required,
            applied_amount=sum((x["applied_amount"] for x in items), ZERO),
            pending_amount=sum((x["pending_amount"] for x in items), ZERO),
            lines=items,
        )
    )


def application_details(session, line_id):
    reversals = select(Allocation.reverses_allocation_id).where(Allocation.entry_type == "REVERSAL")
    return [
        dict(
            id=entry.id,
            provision_id=entry.provision_id,
            provision_amount=entry.provision_release_amount,
            provision_currency=currency,
            invoice_amount=entry.invoice_allocated_amount,
            fx=entry.fx_evidence or {},
        )
        for entry, currency in session.execute(
            select(Allocation, Provision.currency)
            .join(Provision)
            .where(
                Allocation.invoice_line_id == line_id,
                Allocation.entry_type == "MATCH",
                Allocation.id.not_in(reversals),
            )
            .order_by(Allocation.accepted_at, Allocation.id)
        )
    ]


def set_settlement_fx(session, row, fx, user, request):
    before = (row.source_data or {}).get("settlement_fx")
    after = fx.model_dump(mode="json")
    if before == after:
        return
    row.source_data = {**(row.source_data or {}), "settlement_fx": after}
    audit_event(
        session,
        request,
        user,
        "INVOICE_FX_UPDATED",
        invoice_id=row.id,
        before={"settlement_fx": before},
        after={"settlement_fx": after},
        rule_version=FX_RULE,
    )


def last_invoice_period(session, invoice_id):
    return session.scalar(
        select(func.max(Allocation.period_month))
        .join(InvoiceLine)
        .where(InvoiceLine.invoice_id == invoice_id)
    )


def matching_provisions(line, supplier_id):
    return select(Provision).where(
        Provision.shipment_id == line.shipment_id,
        Provision.supplier_id == supplier_id,
        Provision.charge_code == line.charge_code,
    )


def match_invoice(session, row, period, user, request, *, new_provision=None, batch_lines=None):
    if row.status in {"CANCELLED", "REJECTED"}:
        raise HTTPException(409, "No se puede conciliar una factura cancelada o rechazada")
    if not row.accounting_period or (new_provision is None and period < row.accounting_period):
        raise HTTPException(422, "La conciliación no puede ser anterior al registro de la factura")
    fx = invoice_fx(row)
    if new_provision is not None and new_provision.currency != row.currency and fx is None:
        return []
    lines = session.scalars(
        select(InvoiceLine)
        .where(InvoiceLine.invoice_id == row.id)
        .order_by(InvoiceLine.shipment_id, InvoiceLine.line_no)
    ).all()
    last_period = last_invoice_period(session, row.id)
    if new_provision is not None:
        last_release = session.scalar(
            select(func.max(Allocation.period_month)).where(
                Allocation.provision_id == new_provision.id
            )
        )
        period = max(period, row.accounting_period, last_period or period, last_release or period)
        is_open = session.scalar(
            lock_rows(
                select(AccountingPeriod.period_month).where(
                    AccountingPeriod.period_month == period, AccountingPeriod.status == "OPEN"
                ),
                AccountingPeriod,
                read=True,
            )
        )
        if not is_open:
            return []
    if last_period and period < last_period:
        raise HTTPException(409, "No se puede conciliar antes del último movimiento de la factura")
    applications = []
    for line in lines:
        if batch_lines is not None and line.id not in batch_lines:
            continue
        if new_provision is not None and (
            line.shipment_id != new_provision.shipment_id
            or line.charge_code != new_provision.charge_code
        ):
            continue
        remaining = line.net_amount - applied(session, line.id)
        if remaining <= 0 or not line.shipment_id:
            continue
        eligible = (
            matching_provisions(line, row.supplier_id)
            .where(
                Provision.currency.in_(["USD", "MXN"] if fx else [row.currency]),
                Provision.month_accrued <= period,
                Provision.status.in_(["OPEN", "PARTIALLY_MATCHED"]),
            )
            .order_by(
                case((Provision.currency == row.currency, 0), else_=1),
                Provision.month_accrued,
                Provision.id,
            )
        )
        if new_provision is not None:
            eligible = eligible.where(Provision.id == new_provision.id)
        provisions = session.scalars(lock_rows(eligible, Provision)).all()
        for provision in provisions:
            newest = session.scalar(
                select(func.max(Allocation.period_month)).where(
                    Allocation.provision_id == provision.id
                )
            )
            if newest and period < newest:
                if batch_lines is not None:
                    continue
                raise HTTPException(
                    409, "La referencia tiene movimientos posteriores; usa ese mes o uno posterior"
                )
            balance = provision.total_amount - released(session, provision.id)
            release_amount, invoice_amount = settlement_amounts(
                balance, remaining, provision.currency, row.currency, fx
            )
            if release_amount <= 0 or invoice_amount <= 0:
                continue
            entry = Allocation(
                id=uuid4(),
                provision_id=provision.id,
                invoice_line_id=line.id,
                entry_type="MATCH",
                period_month=period,
                provision_release_amount=release_amount,
                invoice_allocated_amount=invoice_amount,
                **allocation_fx(fx, provision.currency, row.currency),
                decision="GREEN",
                rule_version=FX_RULE
                if provision.currency != row.currency
                else "REFERENCE_USD_AMOUNT_V1"
                if (row.source_data or {}).get("amount_basis") == "USD_AMOUNT"
                else RULE,
                accepted_by_id=user.id,
                idempotency_key=str(uuid4()),
            )
            session.add(entry)
            session.flush()
            before = {"status": provision.status, "balance": balance}
            update_provision(session, provision, user, period)
            audit_event(
                session,
                request,
                user,
                "INVOICE_MATCHED",
                shipment_id=line.shipment_id,
                provision_id=provision.id,
                invoice_id=row.id,
                allocation_id=entry.id,
                before=before,
                after={
                    "status": provision.status,
                    "balance": balance - release_amount,
                    "amount": invoice_amount,
                    "currency": row.currency,
                    "provision_amount": release_amount,
                    "provision_currency": provision.currency,
                    "settlement_fx": fx.model_dump(mode="json")
                    if provision.currency != row.currency
                    else None,
                    "invoice_number": row.invoice_number_raw,
                    "period_month": period,
                },
                rule_version=entry.rule_version,
            )
            remaining -= invoice_amount
            applications.append(
                dict(
                    line_id=line.id,
                    provision_id=provision.id,
                    provision_line_no=provision.line_no,
                    provision_month=provision.month_accrued,
                    provision_currency=provision.currency,
                    invoice_amount=invoice_amount,
                    provision_amount=release_amount,
                )
            )
            if remaining == 0:
                break
    if batch_lines is not None and not applications:
        return []
    pending = sum((line.net_amount - applied(session, line.id) for line in lines), ZERO)
    row.status = "APPROVED" if pending == 0 else "UNDER_REVIEW"
    # Version also advances when matching additional lines while status stays UNDER_REVIEW.
    if applications:
        row.row_version += 1
    session.flush()
    return applications


def apply_pending_invoices(session, provision, company_code, user, request):
    """Consume the newly available balance in invoice issue-date order."""
    invoice_ids = select(InvoiceLine.invoice_id).where(
        InvoiceLine.shipment_id == provision.shipment_id,
        InvoiceLine.charge_code == provision.charge_code,
    )
    statement = (
        select(Invoice)
        .where(
            Invoice.id.in_(invoice_ids),
            Invoice.company_code == company_code,
            Invoice.supplier_id == provision.supplier_id,
            Invoice.accounting_period.is_not(None),
            Invoice.status.in_(["RECEIVED", "UNDER_REVIEW"]),
        )
        .order_by(*INVOICE_PRIORITY)
        .execution_options(populate_existing=True)
    )
    for invoice in session.scalars(lock_rows(statement, Invoice)):
        match_invoice(
            session,
            invoice,
            provision.month_accrued,
            user,
            request,
            new_provision=provision,
        )
        if provision.status == "CLOSED":
            break


@router.get("/owners")
def owners(session: DB, user: Actor):
    statement = select(User).where(
        User.analyst_code.in_(MASTER_ANALYST_CODES.values()), User.is_active == true()
    )
    if user.role == "OPERATOR":
        statement = statement.where(User.id == user.id)
    return [
        dict(id=x.id, display_name=x.display_name)
        for x in session.scalars(statement.order_by(User.display_name))
    ]


@router.get("/references")
def references(
    session: DB,
    user: Actor,
    q: Annotated[str, Query(max_length=160)] = "",
    company_code: Annotated[str | None, Query(min_length=1, max_length=32)] = None,
):
    statement = finance_scope(
        select(Shipment).where(Shipment.status != "CANCELLED", Shipment.reference_raw.is_not(None)),
        user,
    )
    if company_code is not None:
        statement = statement.where(Shipment.company_code == company_code)
    if q.strip():
        value = q.strip()
        aliases = select(ShipmentIdentifier.shipment_id).where(
            ShipmentIdentifier.raw_value.icontains(value, autoescape=True)
        )
        statement = statement.where(
            or_(Shipment.reference_raw.icontains(value, autoescape=True), Shipment.id.in_(aliases))
        )
    statement = statement.outerjoin(User, User.id == Shipment.owner_id)
    return [
        dict(
            id=x.id,
            reference=x.reference_raw,
            company_code=x.company_code,
            owner_id=x.owner_id,
            owner_name=name,
            business_unit=x.business_unit,
        )
        for x, name in session.execute(
            statement.with_only_columns(Shipment, User.display_name)
            .order_by(Shipment.reference_raw)
            .limit(30)
        )
    ]


@router.post("/periods", status_code=201)
def create_period(period_month: date, session: DB, user: FinanceWriter, request: Request):
    month_check(period_month)
    row = session.get(AccountingPeriod, period_month)
    if row is None:
        row = AccountingPeriod(period_month=period_month, status="OPEN")
        session.add(row)
        audit_event(session, request, user, "PERIOD_CREATED", after={"period_month": period_month})
        commit(session)
    elif row.status != "OPEN":
        raise HTTPException(409, "Ese periodo ya está cerrado")
    return dict(period_month=row.period_month, status=row.status)


@router.post("/provisions", response_model=ProvisionRead, status_code=201)
def create_provision(data: ProvisionCreate, session: DB, user: FinanceWriter, request: Request):
    ensure_period(session, user, request, data.month_accrued)
    shipments = lock_shipments(session, [data.shipment_id])
    if not shipments:
        raise HTTPException(404, "Referencia no encontrada")
    if shipments[0].status == "CANCELLED":
        raise HTTPException(409, "La referencia está cancelada")
    supplier_valid(session, data.supplier_id)
    [row] = register_provisions(session, user, request, [(data, shipments[0].company_code, {})])
    commit(session)
    session.refresh(row)
    return row


def validate_active_provision(data):
    if (
        data.amount is None
        or data.extra_charges is None
        or not data.currency
        or data.amount + data.extra_charges <= 0
    ):
        raise HTTPException(422, "Captura moneda e importe neto positivo")


def register_provisions(session, user, request, entries):
    """Write already resolved costs and reconcile them in the caller's transaction."""
    approved_at = datetime.now(UTC)
    rows = []
    for data, _, _ in entries:
        validate_active_provision(data)
        rows.append(
            Provision(
                id=uuid4(),
                **data.model_dump(),
                status="OPEN",
                approved_at=approved_at,
                approved_by_id=user.id,
            )
        )
    session.add_all(rows)
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        raise HTTPException(
            409, "Ya existe esa línea de provisión para la referencia y proveedor"
        ) from None
    for row, (data, company_code, source) in zip(rows, entries, strict=True):
        audit_event(
            session,
            request,
            user,
            "PROVISION_CREATED",
            shipment_id=row.shipment_id,
            provision_id=row.id,
            after={**data.model_dump(mode="json"), **source},
        )
        audit_event(
            session,
            request,
            user,
            "PROVISION_APPROVED",
            shipment_id=row.shipment_id,
            provision_id=row.id,
            after={
                "status": "OPEN",
                "automatic": True,
                "total_amount": row.total_amount,
                "currency": row.currency,
                "month_accrued": row.month_accrued,
            },
        )
        apply_pending_invoices(session, row, company_code, user, request)
    return rows


@router.post("/provisions/{provision_id}/approve", response_model=ProvisionRead)
def approve(
    provision_id: UUID, data: VersionCommand, session: DB, user: FinanceWriter, request: Request
):
    row = session.get(Provision, provision_id)
    if row is None:
        raise HTTPException(404, "Provisión no encontrada")
    open_period(session, row.month_accrued)
    [shipment] = lock_shipments(session, [row.shipment_id])
    session.scalar(
        lock_rows(select(Provision).where(Provision.id == row.id), Provision).execution_options(
            populate_existing=True
        )
    )
    version_matches(row, data.expected_version)
    if row.status in {"OPEN", "PARTIALLY_MATCHED", "CLOSED"}:
        return row
    if (
        row.status != "DRAFT"
        or row.total_amount is None
        or row.total_amount <= 0
        or not row.currency
    ):
        raise HTTPException(409, "Solo se aprueban borradores completos con importe positivo")
    row.status, row.approved_at, row.approved_by_id = "OPEN", datetime.now(UTC), user.id
    audit_event(
        session,
        request,
        user,
        "PROVISION_APPROVED",
        shipment_id=row.shipment_id,
        provision_id=row.id,
        before={"status": "DRAFT"},
        after={
            "status": "OPEN",
            "total_amount": row.total_amount,
            "currency": row.currency,
            "month_accrued": row.month_accrued,
        },
    )
    apply_pending_invoices(session, row, shipment.company_code, user, request)
    commit(session)
    session.refresh(row)
    return row


@router.post("/provisions/{provision_id}/cancel", response_model=ProvisionRead)
def cancel_provision(
    provision_id: UUID, data: CancelProvision, session: DB, user: FinanceWriter, request: Request
):
    row = session.get(Provision, provision_id)
    if row is None:
        raise HTTPException(404, "Provisión no encontrada")
    if data.period_month < row.month_accrued:
        raise HTTPException(422, "La cancelación no puede ser anterior al mes de la provisión")
    ensure_period(session, user, request, data.period_month)
    # Do not rewrite a later closed accounting period by backdating a cancellation.
    if session.scalar(
        select(AccountingPeriod.period_month)
        .where(
            AccountingPeriod.period_month >= data.period_month,
            AccountingPeriod.status == "CLOSED",
        )
        .limit(1)
    ):
        raise HTTPException(
            409, "Hay un periodo cerrado posterior. Usa un mes abierto después del cierre."
        )
    # Serialize with invoice matching, approvals and reversals for this reference.
    lock_shipments(session, [row.shipment_id])
    row = session.scalar(
        lock_rows(
            select(Provision).where(Provision.id == provision_id), Provision
        ).execution_options(populate_existing=True)
    )
    if row is None:
        raise HTTPException(404, "Provisión no encontrada")
    version_matches(row, data.expected_version)
    if row.status not in {"OPEN", "DRAFT"} or session.scalar(
        select(Allocation.id).where(Allocation.provision_id == row.id).limit(1)
    ):
        raise HTTPException(
            409, "Solo se pueden cancelar provisiones sin aplicaciones ni movimientos de factura."
        )
    balance = (row.total_amount or ZERO) if row.status == "OPEN" else ZERO
    before = {
        "status": row.status,
        "total_amount": row.total_amount,
        "currency": row.currency,
        "month_accrued": row.month_accrued,
        "balance": balance,
    }
    row.status = "CANCELLED"
    row.terminal_at = datetime.now(UTC)
    row.terminal_period = data.period_month
    row.terminal_by_id = user.id
    row.terminal_reason = data.reason
    audit_event(
        session,
        request,
        user,
        "PROVISION_CANCELLED",
        shipment_id=row.shipment_id,
        provision_id=row.id,
        before=before,
        after={
            **before,
            "status": "CANCELLED",
            "period_month": data.period_month,
            "reason": data.reason,
            "adjustment_amount": -balance,
            "balance": ZERO,
        },
    )
    commit(session)
    session.refresh(row)
    return row


@router.post("/invoices", status_code=201)
def create_invoice(data: InvoiceCreate, session: DB, user: FinanceWriter, request: Request):
    return register_invoice(data, session, user, request)


def register_invoice(data, session, user, request, *, source_data=None, persist=True):
    ensure_period(session, user, request, data.accounting_period)
    supplier_valid(session, data.supplier_id)
    try:
        normalized = normalize_identifier(data.invoice_number)
    except ValueError:
        raise HTTPException(422, "El folio solo admite letras, números y separadores") from None
    if session.scalar(
        select(Invoice.id).where(
            Invoice.company_code == data.company_code,
            Invoice.supplier_id == data.supplier_id,
            Invoice.invoice_number_normalized == normalized,
        )
    ):
        raise HTTPException(409, "Esa factura ya está registrada para la empresa y proveedor")
    resolved = []
    for item in data.lines:
        value = normalize_reference(item.reference)
        ids = select(ShipmentIdentifier.shipment_id).where(
            ShipmentIdentifier.kind == "REFERENCE", ShipmentIdentifier.normalized_value == value
        )
        candidates = session.scalars(
            select(Shipment).where(
                Shipment.company_code == data.company_code,
                active_sheet(),
                or_(Shipment.reference_normalized == value, Shipment.id.in_(ids)),
            )
        ).all()
        if len(candidates) != 1:
            raise HTTPException(
                422, f"La referencia {item.reference} no identifica un embarque de esa empresa"
            )
        resolved.append((item, candidates[0]))
    locked = lock_shipments(session, [shipment.id for _, shipment in resolved])
    for shipment in locked:
        session.refresh(shipment)
        if (shipment.source_metadata or {}).get(REMOVED):
            raise HTTPException(409, "La referencia fue eliminada del master. Revisa la factura.")
    row = Invoice(
        id=uuid4(),
        supplier_id=data.supplier_id,
        company_code=data.company_code,
        invoice_number_raw=data.invoice_number.strip(),
        invoice_number_normalized=normalized,
        normalization_version="IDENTIFIER_V1",
        issue_date=data.issue_date,
        accounting_period=data.accounting_period,
        currency=data.currency,
        net_amount=sum(x.net_amount for x in data.lines),
        tax_amount=sum(x.tax_amount for x in data.lines),
        status="RECEIVED",
        uploaded_by_id=user.id,
        source_data=source_data or {},
        document_sha256=(source_data or {}).get("sha256"),
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        raise HTTPException(409, "La factura ya fue registrada; actualiza la lista") from None
    for index, (item, shipment) in enumerate(resolved, 1):
        line = InvoiceLine(
            id=uuid4(),
            invoice_id=row.id,
            shipment_id=shipment.id,
            line_no=index,
            charge_code=item.charge_code,
            description=item.description,
            net_amount=item.net_amount,
            tax_amount=item.tax_amount,
        )
        session.add(line)
        session.flush()
        if item.account_code:
            session.add(InvoiceLineAccount(invoice_line_id=line.id, account_code=item.account_code))
        session.add(
            InvoiceLineIdentifier(
                invoice_line_id=line.id,
                kind="REFERENCE",
                raw_value=item.reference,
                normalized_value=normalize_reference(item.reference),
                normalization_version=VERSION,
            )
        )
        audit_event(
            session,
            request,
            user,
            "INVOICE_REGISTERED",
            shipment_id=shipment.id,
            invoice_id=row.id,
            after={
                "invoice_number": row.invoice_number_raw,
                "line_no": index,
                "reference": shipment.reference_raw,
                "net_amount": item.net_amount,
                "tax_amount": item.tax_amount,
                "currency": row.currency,
                "accounting_period": row.accounting_period,
                "amount_basis": (source_data or {}).get("amount_basis", "NET"),
                "source_file": (source_data or {}).get("filename"),
                "source_rows": (source_data or {}).get("row_numbers"),
            },
        )
    session.flush()
    if data.fx:
        set_settlement_fx(session, row, data.fx, user, request)
    match_invoice(session, row, data.accounting_period, user, request)
    if persist:
        commit(session)
        session.refresh(row)
        return invoice_snapshot(session, row)
    return row


def invoice_order(session, field):
    if field == "invoice_number":
        return func.lower(Invoice.invoice_number_raw)
    if field == "issue_date":
        return Invoice.issue_date
    if field == "net_amount":
        return Invoice.net_amount
    consumed = (
        select(func.sum(Allocation.invoice_allocated_amount))
        .select_from(InvoiceLine)
        .join(Allocation, Allocation.invoice_line_id == InvoiceLine.id)
        .where(InvoiceLine.invoice_id == Invoice.id)
        .correlate(Invoice)
        .scalar_subquery()
    )
    consumed = func.coalesce(consumed, 0)
    if session.get_bind().dialect.name == "sqlite":
        # SQLite's exact aggregate returns text. Applied money for an individual
        # invoice fits in its scaled integer range, so sort it as an integer.
        consumed = cast(consumed, BigInteger)
    if session.get_bind().dialect.name == "mssql":
        # SUM returns decimal(38,4). Reduce precision before decimal subtraction
        # so SQL Server doesn't drop a decimal place from the pending amount.
        consumed = cast(consumed, Numeric(28, 4))
    if field == "applied_amount":
        return consumed
    # The invoice net is the sum of its lines. Cancelled invoices have no
    # pending amount, including any portion that was never applied.
    return case((Invoice.status == "CANCELLED", 0), else_=Invoice.net_amount - consumed)


def invoice_list_statement(query):
    month, from_month, to_month = query.month, query.from_month, query.to_month
    statement = select(Invoice)
    if from_month is not None or to_month is not None:
        if month is not None:
            raise HTTPException(422, "Usa un mes contable o un rango para la consulta")
        if from_month is None or to_month is None:
            raise HTTPException(422, "Selecciona el mes inicial y el mes final")
        month_check(from_month)
        month_check(to_month)
        if from_month > to_month:
            raise HTTPException(422, "El mes inicial debe ser anterior o igual al mes final")
        statement = statement.where(Invoice.accounting_period.between(from_month, to_month))
    elif month is not None:
        statement = statement.where(Invoice.accounting_period == month_check(month))
    lines = select(InvoiceLine.invoice_id)
    if query.charge_code:
        lines = lines.where(InvoiceLine.charge_code == query.charge_code)
        statement = statement.where(Invoice.id.in_(lines))
    if term := query.q.strip():
        refs = lines.outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id).where(
            invoice_line_reference().icontains(term, autoescape=True)
        )
        matching_suppliers = select(Supplier.id).where(
            Supplier.legal_name.icontains(term, autoescape=True)
        )
        statement = statement.where(
            or_(
                Invoice.invoice_number_raw.icontains(term, autoescape=True),
                Invoice.id.in_(refs),
                Invoice.supplier_id.in_(matching_suppliers),
            )
        )
    for key in ("status", "currency", "supplier_id", "company_code"):
        if value := getattr(query, key):
            statement = statement.where(getattr(Invoice, key) == value)
    return statement


def invoice_page(session, statement, query):
    total = session.scalar(select(func.count()).select_from(statement.subquery()))
    if query.sort_by:
        value = invoice_order(session, query.sort_by)
        statement = statement.order_by(
            value.asc() if query.sort_direction == "asc" else value.desc()
        )
    rows = session.scalars(
        statement.order_by(Invoice.created_at.desc(), Invoice.id)
        .limit(query.limit)
        .offset(query.offset)
    )
    return dict(
        items=[invoice_snapshot(session, x) for x in rows],
        total=total,
        limit=query.limit,
        offset=query.offset,
    )


def invoice_amount_value(session, expression):
    if session.get_bind().dialect.name != "sqlite":
        expression = cast(expression, Numeric(18, 4))
    return func.coalesce(cast(expression, QueryText), "")


def invoice_column_value(session, key):
    if key in INVOICE_AMOUNTS:
        return invoice_amount_value(session, invoice_order(session, key))
    if key == "reference":
        expression = invoice_line_reference()
    elif key == "charge_code":
        expression = InvoiceLine.charge_code
    elif key == "supplier_name":
        expression = (
            select(Supplier.legal_name)
            .where(Supplier.id == Invoice.supplier_id)
            .correlate(Invoice)
            .scalar_subquery()
        )
    else:
        expression = (
            Invoice.invoice_number_raw if key == "invoice_number" else getattr(Invoice, key)
        )
    return func.coalesce(cast(expression, QueryText), "")


def invoice_column_matches(session, expression, values):
    # Use one parameter per column even when thousands of references are selected.
    dialect = session.get_bind().dialect.name
    if dialect == "sqlite":
        selected = select(func.json_each(json.dumps(values)).table_valued("value").c.value)
    elif dialect == "mssql":
        selected = sql_server_values(values)
    else:
        selected = select(func.jsonb_array_elements_text(literal(values, type_=JSONB)))
    return expression.in_(selected)


def invoice_column_options(session, options, key):
    scaled = key in INVOICE_AMOUNTS and session.get_bind().dialect.name == "sqlite"
    return {
        "values": [
            {"value": raw, "display": format(Decimal(raw).scaleb(-4), "f") if scaled else raw}
            for raw in session.scalars(options.distinct())
        ]
    }


@router.get("/invoices")
def invoices(session: DB, user: Actor, query: Annotated[InvoiceListQuery, Query()]):
    finance_reader(user)
    return invoice_page(session, invoice_list_statement(query), query)


@router.post("/invoices/query")
def invoices_by_column(
    session: DB,
    user: Actor,
    query: Annotated[InvoiceListQuery, Query()],
    columns: ColumnQuery[InvoiceColumn],
):
    finance_reader(user)
    statement = invoice_list_statement(query)
    line_columns = {"reference", "charge_code"}
    lines = select(InvoiceLine.invoice_id).outerjoin(
        Shipment, Shipment.id == InvoiceLine.shipment_id
    )
    if query.charge_code:
        lines = lines.where(InvoiceLine.charge_code == query.charge_code)
    has_line_filter = False
    for key, values in columns.filters.items():
        if not values or key == columns.values_for:
            continue
        match = invoice_column_matches(session, invoice_column_value(session, key), values)
        if key in line_columns:
            lines = lines.where(match)
            has_line_filter = True
        else:
            statement = statement.where(match)
    if has_line_filter:
        statement = statement.where(Invoice.id.in_(lines))
    if not columns.values_for:
        return invoice_page(session, statement, query)

    key = columns.values_for
    value = invoice_column_value(session, key)
    if key in line_columns:
        options = lines.with_only_columns(value, maintain_column_froms=True).where(
            InvoiceLine.invoice_id.in_(statement.with_only_columns(Invoice.id))
        )
    else:
        options = statement.with_only_columns(value, maintain_column_froms=True)
    return invoice_column_options(session, options, key)


@router.post("/invoices/{invoice_id}/reconcile")
def reconcile(
    invoice_id: UUID, data: ReconcileCommand, session: DB, user: FinanceWriter, request: Request
):
    open_period(session, data.period_month)
    row = lock_invoice_for_movement(session, invoice_id)
    version_matches(row, data.expected_version)
    if data.fx:
        set_settlement_fx(session, row, data.fx, user, request)
    match_invoice(session, row, data.period_month, user, request)
    commit(session)
    return invoice_snapshot(session, row)


@router.post("/invoices/{invoice_id}/cancel")
def cancel_invoice(
    invoice_id: UUID, data: CancelInvoice, session: DB, user: FinanceWriter, request: Request
):
    open_period(session, data.period_month)
    row = lock_invoice_for_movement(session, invoice_id)
    version_matches(row, data.expected_version)
    if row.status == "CANCELLED":
        raise HTTPException(409, "La factura ya está cancelada")
    if data.period_month < row.accounting_period:
        raise HTTPException(422, "La cancelación no puede ser anterior al registro")
    lines = session.scalars(select(InvoiceLine).where(InvoiceLine.invoice_id == row.id)).all()
    entries = session.scalars(
        select(Allocation).where(
            id_matches(session, Allocation.invoice_line_id, [line.id for line in lines]),
            Allocation.entry_type == "MATCH",
        )
    ).all()
    touched = set()
    for entry in entries:
        newest = session.scalar(
            select(func.max(Allocation.period_month)).where(
                Allocation.provision_id == entry.provision_id
            )
        )
        if data.period_month < newest:
            raise HTTPException(
                409, "La reversión debe registrarse en el mes del último movimiento o uno posterior"
            )
        reverse = Allocation(
            id=uuid4(),
            provision_id=entry.provision_id,
            invoice_line_id=entry.invoice_line_id,
            entry_type="REVERSAL",
            reverses_allocation_id=entry.id,
            period_month=data.period_month,
            provision_release_amount=-entry.provision_release_amount,
            invoice_allocated_amount=-entry.invoice_allocated_amount,
            provision_fx_rate_to_usd=entry.provision_fx_rate_to_usd,
            invoice_fx_rate_to_usd=entry.invoice_fx_rate_to_usd,
            fx_evidence=dict(entry.fx_evidence or {}),
            decision="YELLOW",
            decision_reason=data.reason,
            rule_version=entry.rule_version,
            accepted_by_id=user.id,
            idempotency_key="cancel:" + str(entry.id),
        )
        session.add(reverse)
        touched.add(entry.provision_id)
    session.flush()
    for provision_id in touched:
        provision = session.get(Provision, provision_id)
        before = {
            "status": provision.status,
            "balance": provision.total_amount
            - released(session, provision.id)
            - sum(x.provision_release_amount for x in entries if x.provision_id == provision.id),
        }
        update_provision(session, provision, user, data.period_month)
        audit_event(
            session,
            request,
            user,
            "INVOICE_REVERSED",
            shipment_id=provision.shipment_id,
            provision_id=provision.id,
            invoice_id=row.id,
            before=before,
            after={
                "status": provision.status,
                "balance": provision.total_amount - released(session, provision.id),
                "reason": data.reason,
                "period_month": data.period_month,
                "invoice_number": row.invoice_number_raw,
            },
        )
    for line in lines:
        audit_event(
            session,
            request,
            user,
            "INVOICE_CANCELLED",
            invoice_id=row.id,
            shipment_id=line.shipment_id,
            before={"status": row.status},
            after={
                "status": "CANCELLED",
                "reason": data.reason,
                "period_month": data.period_month,
                "invoice_number": row.invoice_number_raw,
            },
        )
    row.status = "CANCELLED"
    commit(session)
    return invoice_snapshot(session, row)


def balance_rows(
    session,
    user,
    month,
    q="",
    owner_id=None,
    operation_code=None,
    currency=None,
    *,
    supplier_id=None,
    company_code=None,
    charge_code=None,
    search_details=False,
):
    month_check(month)
    sums = (
        select(
            Allocation.provision_id,
            func.sum(
                case(
                    (Allocation.period_month < month, Allocation.provision_release_amount), else_=0
                )
            ).label("prior"),
            func.sum(
                case(
                    (Allocation.period_month == month, Allocation.provision_release_amount), else_=0
                )
            ).label("movement"),
        )
        .where(Allocation.period_month <= month)
        .group_by(Allocation.provision_id)
        .subquery()
    )
    statement = finance_scope(
        select(
            Provision,
            Shipment,
            Supplier.legal_name,
            reporting_supplier(),
            User.display_name,
            func.coalesce(sums.c.prior, 0),
            func.coalesce(sums.c.movement, 0),
            case(
                (select(Allocation.id).where(Allocation.provision_id == Provision.id).exists(), 1),
                else_=0,
            ),
        )
        .join(Shipment, Shipment.id == Provision.shipment_id)
        .join(Supplier, Supplier.id == Provision.supplier_id)
        .join(User, User.id == Shipment.owner_id)
        .outerjoin(sums, sums.c.provision_id == Provision.id)
        .where(Provision.month_accrued <= month),
        user,
    )
    if term := q.strip():
        reference = Shipment.reference_raw.icontains(term, autoescape=True)
        statement = statement.where(
            or_(
                reference,
                Supplier.legal_name.icontains(term, autoescape=True),
                User.display_name.icontains(term, autoescape=True),
            )
            if search_details
            else reference
        )
    if owner_id:
        statement = statement.where(Shipment.owner_id == owner_id)
    if operation_code:
        statement = statement.where(operation_matches(Shipment.operation_code, operation_code))
    if currency:
        statement = statement.where(Provision.currency == currency)
    if supplier_id:
        statement = statement.where(Provision.supplier_id == supplier_id)
    if company_code:
        statement = statement.where(Shipment.company_code == company_code)
    if charge_code:
        statement = statement.where(Provision.charge_code == charge_code)
    result = []
    for p, s, supplier, supplier_group, owner, prior, movement, has_movements in session.execute(
        statement.order_by(Provision.month_accrued, Shipment.reference_raw, Provision.id)
    ):
        total = p.total_amount or ZERO
        cancelled = p.status == "CANCELLED" and p.terminal_period and p.terminal_period <= month
        draft = p.status == "DRAFT" or (p.status == "CANCELLED" and p.approved_at is None)
        # A cancellation is an adjustment in its own month, not a recurring expense.
        # A cancelled draft was never approved and never contributes to the balance.
        opening = total - prior if p.month_accrued < month and not draft else ZERO
        new = total if p.month_accrued == month and not draft else ZERO
        if cancelled and p.terminal_period < month:
            opening = ZERO
        adjustment = (
            -(opening + new - movement) if cancelled and p.terminal_period == month else ZERO
        )
        closing = opening + new + adjustment - movement
        result.append(
            dict(
                id=p.id,
                row_version=p.row_version,
                shipment_id=s.id,
                reference=s.reference_raw,
                owner_name=owner,
                owner_id=s.owner_id,
                operation_code=canonical_operation(s.operation_code),
                company_code=s.company_code,
                supplier_name=supplier,
                supplier_group=supplier_group,
                supplier_id=p.supplier_id,
                charge_code=p.charge_code,
                line_no=p.line_no,
                currency=p.currency,
                month_accrued=p.month_accrued,
                provision_date=p.provision_date,
                period_month=month,
                total_amount=total,
                opening_amount=opening,
                new_amount=new,
                released_amount=movement,
                adjustment_amount=adjustment,
                closing_amount=closing,
                status="CANCELLED"
                if cancelled
                else "DRAFT"
                if draft
                else provision_state(total, prior + movement),
                current_status=p.status,
                can_cancel=p.status in {"OPEN", "DRAFT"} and not has_movements,
                cancellation_reason=p.terminal_reason if cancelled else None,
                cancellation_month=p.terminal_period if cancelled else None,
            )
        )
    return result


def totals(rows):
    values = {}
    for row in rows:
        if row["status"] == "DRAFT" or not row["currency"]:
            continue
        group = values.setdefault(
            row["currency"],
            {
                key: ZERO
                for key in (
                    "opening_amount",
                    "new_amount",
                    "released_amount",
                    "adjustment_amount",
                    "closing_amount",
                )
            },
        )
        for key in group:
            group[key] += row[key]
    return [dict(currency=currency, **amounts) for currency, amounts in sorted(values.items())]


def balance_column_value(row, key):
    if key == "provision_date":
        return row[key].isoformat() if row[key] else row["month_accrued"].isoformat()[:7]
    value = row[key]
    return format(value, ".4f") if isinstance(value, Decimal) else str(value or "")


def balance_list(session, user, query, columns=None):
    rows = balance_rows(
        session,
        user,
        query.month,
        query.q,
        query.owner_id,
        query.operation_code,
        query.currency,
        supplier_id=query.supplier_id,
        company_code=query.company_code,
        charge_code=query.charge_code,
        search_details=True,
    )
    if query.status:
        rows = [row for row in rows if row["status"] == query.status]
    else:
        # Use the status at the requested cutoff. Reports still include the reversal.
        rows = [row for row in rows if row["status"] != "CANCELLED"]
    if columns:
        filters = {
            key: set(values)
            for key, values in columns.filters.items()
            if values and key != columns.values_for
        }
        rows = [
            row
            for row in rows
            if all(balance_column_value(row, key) in values for key, values in filters.items())
        ]
        if columns.values_for:
            return {
                "values": [
                    {"value": value, "display": value}
                    for value in {balance_column_value(row, columns.values_for) for row in rows}
                ]
            }
    sort_by = query.sort_by
    if sort_by:

        def order(row):
            if sort_by == "provision_date":
                return row["provision_date"] or row["month_accrued"]
            if sort_by == "reference":
                return (row["reference"] or "").casefold()
            return row[sort_by]

        rows.sort(key=order, reverse=query.sort_direction == "desc")
    return financial_json(
        dict(
            items=rows[query.offset : query.offset + query.limit],
            total=len(rows),
            limit=query.limit,
            offset=query.offset,
            totals=totals(rows),
        )
    )


@router.get("/balances")
def balances(session: DB, user: Actor, query: Annotated[BalanceListQuery, Query()]):
    return balance_list(session, user, query)


@router.post("/balances/query")
def balances_by_column(
    session: DB,
    user: Actor,
    query: Annotated[BalanceListQuery, Query()],
    columns: ColumnQuery[BalanceColumn],
):
    return balance_list(session, user, query, columns)


def report_data(session, user, month, q="", owner_id=None, operation_code=None):
    balances = balance_rows(session, user, month, q, owner_id, operation_code)
    by_provision = {b["id"]: b for b in balances}
    statement = finance_scope(
        select(
            Allocation,
            Invoice.id,
            Invoice.invoice_number_raw,
            Invoice.currency,
            Invoice.source_data,
            Shipment.reference_raw,
            Supplier.legal_name,
            reporting_supplier(),
            Provision.month_accrued,
            User.display_name,
            Provision.currency,
            Invoice.issue_date,
            Provision.charge_code,
        )
        .join(Provision, Provision.id == Allocation.provision_id)
        .join(Shipment, Shipment.id == Provision.shipment_id)
        .join(InvoiceLine, InvoiceLine.id == Allocation.invoice_line_id)
        .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .join(User, User.id == Allocation.accepted_by_id)
        .where(Allocation.period_month == month),
        user,
    )
    pending_reference = invoice_line_reference()
    pending_stmt = finance_scope(
        select(InvoiceLine, Invoice, pending_reference, Supplier.legal_name, reporting_supplier())
        .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
        .outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(Invoice.accounting_period <= month, Invoice.status != "REJECTED"),
        user,
    )
    if owner_id:
        statement = statement.where(Shipment.owner_id == owner_id)
        pending_stmt = pending_stmt.where(Shipment.owner_id == owner_id)
    if operation_code:
        condition = operation_matches(Shipment.operation_code, operation_code)
        statement, pending_stmt = statement.where(condition), pending_stmt.where(condition)
    if term := q.strip():
        statement = statement.where(Shipment.reference_raw.icontains(term, autoescape=True))
        pending_stmt = pending_stmt.where(pending_reference.icontains(term, autoescape=True))
    movements = [
        dict(
            id=a.id,
            provision_id=a.provision_id,
            reference=ref,
            invoice_id=invoice_id,
            invoice_number=number,
            supplier_name=supplier,
            supplier_group=supplier_group,
            currency=currency,
            month_accrued=origin,
            period_month=a.period_month,
            entry_type=a.entry_type,
            amount=a.invoice_allocated_amount,
            provision_amount=a.provision_release_amount,
            provision_currency=provision_currency,
            fx=a.fx_evidence or {},
            actor_name=actor,
            occurred_at=a.accepted_at,
            issue_date=issue_date,
            charge_code=charge_code,
            closing_amount=by_provision[a.provision_id]["closing_amount"],
            provision_status=by_provision[a.provision_id]["status"],
            amount_basis=(source or {}).get("amount_basis", "NET"),
        )
        for a, invoice_id, number, currency, source, ref, supplier, supplier_group, origin, actor, provision_currency, issue_date, charge_code in session.execute(
            statement.order_by(Allocation.accepted_at, Allocation.id)
        )
    ]
    pending = []
    # Cancellation takes effect in its accounting month, not retroactively in earlier reports.
    cancellations = dict(
        session.execute(
            select(
                ReconciliationLog.invoice_id,
                func.min(ReconciliationLog.after_values["period_month"].as_string()),
            )
            .where(ReconciliationLog.event_type == "INVOICE_CANCELLED")
            .group_by(ReconciliationLog.invoice_id)
        ).all()
    )
    sums = dict(
        session.execute(
            select(Allocation.invoice_line_id, func.sum(Allocation.invoice_allocated_amount))
            .where(Allocation.period_month <= month)
            .group_by(Allocation.invoice_line_id)
        ).all()
    )
    for line, inv, ref, supplier, supplier_group in session.execute(
        pending_stmt.order_by(Invoice.accounting_period, Invoice.id, InvoiceLine.line_no)
    ):
        cancelled_in = cancellations.get(inv.id)
        if (cancelled_in and cancelled_in <= month.isoformat()) or (
            inv.status == "CANCELLED" and not cancelled_in
        ):
            continue
        remaining = line.net_amount - sums.get(line.id, ZERO)
        if remaining > 0:
            pending.append(
                dict(
                    reference=ref or "Sin referencia",
                    invoice_id=inv.id,
                    supplier_group=supplier_group,
                    invoice_number=inv.invoice_number_raw,
                    issue_date=inv.issue_date,
                    supplier_name=supplier,
                    period_month=inv.accounting_period,
                    currency=inv.currency,
                    amount_basis=(inv.source_data or {}).get("amount_basis", "NET"),
                    amount=remaining,
                    charge_code=line.charge_code,
                    entry_type="UNPROVISIONED",
                )
            )
    return dict(
        month=month,
        balances=balances,
        totals=totals(balances),
        movements=movements,
        pending_invoices=pending,
    )


@router.get("/report")
def report(
    session: DB,
    user: Actor,
    month: date,
    q: str = "",
    owner_id: UUID | None = None,
    operation_code: str | None = None,
):
    return financial_json(report_data(session, user, month, q, owner_id, operation_code))


def safe_csv(value):
    if value is None:
        return ""
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@", "\t", "\r", "\n")):
        return "'" + value
    return str(value)


@router.get("/report.csv")
def report_csv(
    session: DB,
    user: Actor,
    month: date,
    q: str = "",
    owner_id: UUID | None = None,
    operation_code: str | None = None,
):
    data = report_data(session, user, month, q, owner_id, operation_code)
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(
        [
            "Tipo",
            "Mes reporte",
            "Referencia",
            "Proveedor",
            "Concepto",
            "Moneda",
            "Mes origen/registro",
            "Factura",
            "Provision original",
            "Saldo inicial",
            "Alta del mes",
            "Provision aplicada del mes",
            "Ajuste",
            "Saldo final",
            "Movimiento factura",
            "Estado",
            "Usuario",
            "Base de conciliacion",
            "Fecha provision",
            "Moneda provision aplicada",
            "Importe provision aplicado",
            "MXN por USD",
            "Fecha tipo de cambio",
            "Fecha factura",
            "Fecha aplicacion UTC",
            "Mes aplicacion",
            "Saldo provision al cierre",
            "Estado provision al cierre",
            "Grupo proveedor",
        ]
    )
    for b in data["balances"]:
        writer.writerow(
            [
                safe_csv(x)
                for x in [
                    "SALDO",
                    month,
                    b["reference"],
                    b["supplier_name"],
                    b["charge_code"],
                    b["currency"],
                    b["month_accrued"],
                    "",
                    b["total_amount"],
                    b["opening_amount"],
                    b["new_amount"],
                    b["released_amount"],
                    b["adjustment_amount"],
                    b["closing_amount"],
                    "",
                    b["status"],
                    b["owner_name"],
                    "",
                    b["provision_date"] or "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    b["closing_amount"],
                    b["status"],
                    b["supplier_group"],
                ]
            ]
        )
    for m in data["movements"] + data["pending_invoices"]:
        writer.writerow(
            [
                safe_csv(x)
                for x in [
                    m["entry_type"],
                    month,
                    m["reference"],
                    m["supplier_name"],
                    m.get("charge_code", ""),
                    m["currency"],
                    m.get("month_accrued", m["period_month"]),
                    m["invoice_number"],
                    "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    m["amount"],
                    "",
                    m.get("actor_name", ""),
                    m.get("amount_basis", "NET"),
                    "",
                    m.get("provision_currency", ""),
                    m.get("provision_amount", ""),
                    m.get("fx", {}).get("mxn_per_usd", ""),
                    m.get("fx", {}).get("rate_date", ""),
                    m.get("issue_date", ""),
                    m.get("occurred_at", ""),
                    m["period_month"] if m["entry_type"] != "UNPROVISIONED" else "",
                    m.get("closing_amount", ""),
                    m.get("provision_status", ""),
                    m["supplier_group"],
                ]
            ]
        )
    return Response(
        "\ufeff" + buffer.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="conciliacion-{month:%Y-%m}.csv"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/history")
def history(
    session: DB,
    user: Actor,
    limit: Limit = 20,
    offset: Offset = 0,
    q: str = "",
    actor: str = "",
    action: str = "",
    date_from: date | None = None,
    date_to: date | None = None,
    owner_id: UUID | None = None,
    operation_code: str | None = None,
    shipment_id: UUID | None = None,
):
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "La fecha inicial es posterior a la final")
    master_owner = aliased(User)
    statement = (
        select(
            ReconciliationLog, User.display_name, User.email, Shipment.reference_raw, master_owner
        )
        .outerjoin(User, User.id == ReconciliationLog.actor_user_id)
        .outerjoin(Shipment, Shipment.id == ReconciliationLog.shipment_id)
        .outerjoin(master_owner, master_owner.id == Shipment.owner_id)
    )
    if user.role not in {"SUPER_ADMIN", "MANAGER", "FINANCE"}:
        statement = statement.where(Shipment.owner_id == user.id)
    elif user.role != "SUPER_ADMIN":
        statement = statement.where(ReconciliationLog.shipment_id.is_not(None))
    for column, value in (
        (Shipment.id, shipment_id),
        (Shipment.owner_id, owner_id),
        (Shipment.operation_code, operation_code),
        (ReconciliationLog.event_type, action),
    ):
        if value:
            statement = statement.where(column == value)
    if q.strip():
        statement = statement.where(Shipment.reference_raw.icontains(q.strip(), autoescape=True))
    if actor.strip():
        statement = statement.where(
            or_(
                User.display_name.icontains(actor.strip(), autoescape=True),
                ReconciliationLog.evidence["actor_name"].astext.icontains(
                    actor.strip(), autoescape=True
                ),
            )
        )
    # UTC day boundaries are explicit; the UI labels this date filter UTC.
    if date_from:
        statement = statement.where(
            ReconciliationLog.occurred_at >= datetime.combine(date_from, time.min, UTC)
        )
    if date_to:
        statement = statement.where(
            ReconciliationLog.occurred_at
            < datetime.combine(date_to + timedelta(days=1), time.min, UTC)
        )
    total = session.scalar(select(func.count()).select_from(statement.order_by(None).subquery()))
    rows = session.execute(
        statement.order_by(ReconciliationLog.occurred_at.desc(), ReconciliationLog.id)
        .limit(limit)
        .offset(offset)
    )
    items = []
    ignored = {"id", "row_version", "created_at", "updated_at"}
    for log, name, email, ref, owner in rows:
        before, after = log.before_values or {}, log.after_values or {}
        changes = [
            dict(field=key, before=before.get(key), after=after.get(key))
            for key in sorted((before.keys() | after.keys()) - ignored - {"master_data"})
            if before.get(key) != after.get(key)
            and (key not in {"cell_fills", "cell_font_colors"} or before.get(key) or after.get(key))
        ]
        changes.extend(
            master_changes(before.get("master_data"), after.get("master_data"), layout_code(owner))
        )
        items.append(
            dict(
                id=log.id,
                reference=ref,
                event_type=log.event_type,
                occurred_at=log.occurred_at,
                actor_name=(log.evidence or {}).get("actor_name") or name or log.service_actor,
                actor_email=(log.evidence or {}).get("actor_email") or email,
                shipment_id=log.shipment_id,
                provision_id=log.provision_id,
                invoice_id=log.invoice_id,
                changes=changes,
            )
        )
    return dict(items=items, total=total, limit=limit, offset=offset)


@router.get("/references/{shipment_id}/activity")
def reference_activity(shipment_id: UUID, session: DB, user: Actor):
    shipment = session.scalar(
        finance_scope(select(Shipment).where(Shipment.id == shipment_id), user)
    )
    if not shipment:
        raise HTTPException(404, "Referencia no disponible para tu usuario")
    provisions = session.execute(
        select(Provision, Supplier.legal_name)
        .join(Supplier)
        .where(Provision.shipment_id == shipment_id)
        .order_by(Provision.month_accrued, Provision.id)
    ).all()
    lines = session.execute(
        select(InvoiceLine, Invoice, Supplier.legal_name)
        .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(InvoiceLine.shipment_id == shipment_id)
        .order_by(Invoice.accounting_period, Invoice.created_at)
    ).all()
    return financial_json(
        dict(
            reference=shipment.reference_raw,
            provisions=[
                dict(
                    id=p.id,
                    supplier=supplier,
                    concept=p.charge_code,
                    month=p.month_accrued,
                    provision_date=p.provision_date,
                    currency=p.currency,
                    total=p.total_amount,
                    balance=p.total_amount - released(session, p.id)
                    if p.total_amount is not None and p.status not in {"DRAFT", "CANCELLED"}
                    else None,
                    status=p.status,
                )
                for p, supplier in provisions
            ],
            invoices=[
                dict(
                    id=line.id,
                    invoice_number=invoice.invoice_number_raw,
                    supplier=supplier,
                    concept=line.charge_code,
                    month=invoice.accounting_period,
                    currency=invoice.currency,
                    amount=line.net_amount,
                    applied=applied(session, line.id),
                    status=invoice.status,
                    amount_basis=(invoice.source_data or {}).get("amount_basis", "NET"),
                    applications=application_details(session, line.id),
                )
                for line, invoice, supplier in lines
            ],
            history=history(session, user, limit=100, shipment_id=shipment_id),
        )
    )
