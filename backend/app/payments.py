"""Supplier payment evidence and the monthly result, by accounting month and currency."""

from bisect import bisect_left
from calendar import monthrange
from collections import defaultdict
from datetime import date, timedelta
from hashlib import sha256
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response
from pydantic import Field
from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api import DB, Actor
from app.finance import (
    ZERO,
    Currency,
    FinanceWriter,
    audit_event,
    balance_rows,
    commit,
    ensure_period,
    finance_reader,
    financial_json,
    month_check,
)
from app.invoice_excel import normalized
from app.models import Invoice, InvoicePayment, ReconciliationLog, Supplier, User
from app.payment_excel import HEADERS, PaymentConfirmation, read_payments
from app.schemas import Schema
from app.xlsx import simple_workbook

router = APIRouter(prefix="/api/v1/finance/payments", tags=["Pagos a proveedores"])
Company = Annotated[str, Query(min_length=1, max_length=32)]
Scope = Literal["month", "portfolio"]
State = Literal["PAID", "PARTIAL", "UNPAID", "UNVERIFIED"]


class CloseRecord(Schema):
    fingerprint: str
    revision: int


class CompleteCoverage(Schema):
    all_weeks_reviewed: Literal[True]
    fingerprint: str
    evidence: Annotated[str, Field(min_length=1, max_length=200)]


def report_session(session: DB):
    engine = session.get_bind()
    if engine.dialect.name == "sqlite":
        yield session
    else:
        # Both provision balances and all invoice evidence must come from the same snapshot.
        with Session(engine.execution_options(isolation_level="REPEATABLE READ")) as snapshot:
            try:
                yield snapshot
            except OperationalError as exc:
                if getattr(exc.orig, "sqlstate", None) == "40001":
                    raise HTTPException(
                        409, "Otro movimiento cambió el cierre. Actualiza el reporte"
                    ) from None
                raise


ReportDB = Annotated[Session, Depends(report_session)]


def invoice_rows(session, month, company, currency, scope):
    month_check(month)
    cutoff = month.replace(day=monthrange(month.year, month.month)[1])
    last_confirmation = (
        select(func.max(InvoicePayment.as_of))
        .where(InvoicePayment.invoice_id == Invoice.id, InvoicePayment.as_of <= cutoff)
        .correlate(Invoice)
        .scalar_subquery()
    )
    cancelled_in = (
        select(func.min(ReconciliationLog.after_values["period_month"].as_string()))
        .where(
            ReconciliationLog.invoice_id == Invoice.id,
            ReconciliationLog.event_type == "INVOICE_CANCELLED",
        )
        .correlate(Invoice)
        .scalar_subquery()
    )
    query = (
        select(
            Invoice.id,
            Invoice.invoice_number_raw.label("folio"),
            Supplier.legal_name.label("supplier"),
            Invoice.accounting_period.label("period"),
            Invoice.gross_amount.label("amount"),
            InvoicePayment.paid_amount,
            InvoicePayment.as_of,
            InvoicePayment.evidence,
            InvoicePayment.row_version,
        )
        .select_from(Invoice)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .outerjoin(
            InvoicePayment,
            and_(
                InvoicePayment.invoice_id == Invoice.id, InvoicePayment.as_of == last_confirmation
            ),
        )
        .where(
            Invoice.company_code == company,
            Invoice.currency == currency,
            Invoice.accounting_period == month
            if scope == "month"
            else Invoice.accounting_period <= month,
            Invoice.status != "REJECTED",
            or_(Invoice.status != "CANCELLED", cancelled_in > month.isoformat()),
        )
        .order_by(
            Invoice.accounting_period.desc(),
            Supplier.legal_name,
            Invoice.invoice_number_raw,
            Invoice.id,
        )
    )
    for result in session.execute(query).mappings():
        row = dict(result)
        amount, paid = row["amount"], row["paid_amount"]
        row["outstanding"] = amount - paid if paid is not None else None
        if paid is None:
            row["status"] = "UNVERIFIED"
        elif paid == amount:
            row["status"] = "PAID"
        elif paid == ZERO:
            row["status"] = "UNPAID"
        else:
            row["status"] = "PARTIAL"
        yield row


def close_data(
    session, user, month, company, currency, scope="month", status=None, q="", offset=0, limit=50
):
    month_check(month)
    if month == date.min:
        raise HTTPException(422, "Selecciona un mes con un cierre anterior válido")
    previous = (month - timedelta(days=1)).replace(day=1)

    def provision_at(period):
        balances = balance_rows(session, user, period, currency=currency, company_code=company)
        return sum((b["closing_amount"] for b in balances if b["status"] != "DRAFT"), ZERO)

    prior, current = provision_at(previous), provision_at(month)
    billed = paid = outstanding = unverified = ZERO
    counts = dict.fromkeys(("PAID", "PARTIAL", "UNPAID", "UNVERIFIED"), 0)
    items, matches = [], 0
    evidence = []
    term = q.strip().casefold()
    for row in invoice_rows(session, month, company, currency, scope):
        if row["period"] == month:
            evidence.append(
                (
                    str(row["id"]),
                    row["amount"],
                    row["paid_amount"],
                    row["as_of"],
                    row["row_version"],
                )
            )
            state = row["status"]
            counts[state] += 1
            billed += row["amount"]
            if state == "UNVERIFIED":
                unverified += row["amount"]
            else:
                paid += row["paid_amount"]
                outstanding += row["outstanding"]
        if status and status != row["status"]:
            continue
        if term and term not in row["folio"].casefold() and term not in row["supplier"].casefold():
            continue
        if offset <= matches < offset + limit:
            items.append(row)
        matches += 1
    subtotal = outstanding + current - prior
    digest = sha256()
    for item in (
        month,
        company,
        currency,
        format(prior, ".4f"),
        format(current, ".4f"),
        *sorted(evidence),
    ):
        digest.update(str(item).encode("utf-8") + b"\n")
    last = session.scalar(
        select(ReconciliationLog)
        .where(
            ReconciliationLog.event_type == "MONTHLY_EXPENSE_RECORDED",
            ReconciliationLog.after_values["month"].as_string() == month.isoformat(),
            ReconciliationLog.after_values["company"].as_string() == company,
            ReconciliationLog.after_values["currency"].as_string() == currency,
        )
        .order_by(ReconciliationLog.after_values["revision"].as_integer().desc())
        .limit(1)
    )
    return financial_json(
        dict(
            month=month,
            prior_month=previous,
            company=company,
            currency=currency,
            counts=counts,
            billed=billed,
            verified_paid=paid,
            outstanding=outstanding,
            unverified=unverified,
            provision=current,
            prior_provision=prior,
            confirmed_subtotal=subtotal,
            result=None if counts["UNVERIFIED"] else subtotal,
            items=items,
            total=matches,
            fingerprint=digest.hexdigest(),
            recorded=(
                dict(
                    **last.after_values,
                    recorded_at=last.occurred_at,
                    recorded_by=last.evidence.get("actor_name"),
                )
                if last
                else None
            ),
        )
    )


@router.get("/close")
def monthly_close(
    session: ReportDB,
    user: Actor,
    month: date,
    company: Company,
    currency: Currency,
    scope: Scope = "month",
    status: State | None = None,
    q: Annotated[str, Query(max_length=160)] = "",
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
):
    finance_reader(user)
    return close_data(session, user, month, company, currency, scope, status, q, offset, limit)


@router.post("/close/record")
def record_close(
    session: ReportDB,
    user: FinanceWriter,
    request: Request,
    data: CloseRecord,
    month: date,
    company: Company,
    currency: Currency,
):
    summary = close_data(session, user, month, company, currency, limit=0)
    if company not in request.app.state.settings.company_codes and not any(
        summary["counts"].values()
    ):
        raise HTTPException(422, "Selecciona una empresa configurada o con facturación registrada")
    if summary["result"] is None:
        raise HTTPException(409, "Hay facturas del mes con pago sin confirmar")
    if summary["fingerprint"] != data.fingerprint:
        raise HTTPException(
            409, "Los importes o confirmaciones cambiaron. Revisa el resultado actualizado"
        )
    last = summary["recorded"] or {}
    if last.get("fingerprint") == data.fingerprint:
        return {"revision": last["revision"]}
    if last.get("revision", 0) != data.revision:
        raise HTTPException(409, "Ya se registró otra versión del cierre. Actualiza el reporte")
    ensure_period(session, user, request, month)
    revision = data.revision + 1
    snapshot = {
        key: value for key, value in summary.items() if key not in {"items", "total", "recorded"}
    }
    audit_event(
        session,
        request,
        user,
        "MONTHLY_EXPENSE_RECORDED",
        rule_version="UNPAID_EXPENSE_V1",
        idempotency_key=f"expense:{month}:{company}:{currency}:{revision}",
        after=dict(snapshot, revision=revision),
    )
    commit(session)
    return {"revision": revision}


def store_confirmation(session, user, request, invoice, history, data, open_months, *, source=None):
    if invoice.status in {"REJECTED", "CANCELLED"}:
        raise HTTPException(409, "La factura está rechazada o cancelada")
    if data.as_of < invoice.issue_date or data.paid_amount > invoice.gross_amount:
        raise HTTPException(422, "La fecha precede a la factura o el pago supera su importe")
    position = bisect_left(history, data.as_of, key=lambda p: p.as_of)
    current = (
        history[position]
        if position < len(history) and history[position].as_of == data.as_of
        else None
    )
    if current and (current.paid_amount, current.evidence) == (data.paid_amount, data.evidence):
        return False
    if (
        current is not None
        and (data.expected_version is None or current.row_version != data.expected_version)
    ) or (current is None and data.expected_version is not None):
        raise HTTPException(
            409, "Ya existe otra confirmación para esa fecha. Revisa el detalle antes de corregirla"
        )
    following = position + int(current is not None)
    if (position and history[position - 1].paid_amount > data.paid_amount) or (
        following < len(history) and history[following].paid_amount < data.paid_amount
    ):
        raise HTTPException(
            422,
            "El pagado acumulado debe ser consistente con las confirmaciones anteriores y posteriores",
        )
    effective_month = data.as_of.replace(day=1)
    periods = {effective_month}
    if invoice.accounting_period and effective_month < invoice.accounting_period:
        periods.add(invoice.accounting_period)
    for period in sorted(periods - open_months):
        ensure_period(session, user, request, period)
        open_months.add(period)
    before = {"paid_amount": current.paid_amount, "evidence": current.evidence} if current else None
    if current is None:
        current = InvoicePayment(invoice_id=invoice.id, as_of=data.as_of)
        history.insert(position, current)
        session.add(current)
    current.paid_amount, current.evidence, current.actor_id = (
        data.paid_amount,
        data.evidence,
        user.id,
    )
    audit_event(
        session,
        request,
        user,
        "INVOICE_PAYMENT_CONFIRMED",
        invoice_id=invoice.id,
        rule_version="SUPPLIER_PAYMENT_V1",
        before=before,
        after={
            "as_of": data.as_of,
            "paid_amount": data.paid_amount,
            "evidence": data.evidence,
            "currency": invoice.currency,
            **({"source": source} if source else {}),
        },
    )
    return True


@router.get("/invoices/{invoice_id}/history")
def payment_history(invoice_id: UUID, session: DB, user: Actor):
    finance_reader(user)
    if session.get(Invoice, invoice_id) is None:
        raise HTTPException(404, "Factura no encontrada")
    rows = session.execute(
        select(
            InvoicePayment.as_of,
            InvoicePayment.paid_amount,
            InvoicePayment.evidence,
            InvoicePayment.row_version,
            User.display_name.label("actor"),
        )
        .join(User, User.id == InvoicePayment.actor_id)
        .where(InvoicePayment.invoice_id == invoice_id)
        .order_by(InvoicePayment.as_of.desc())
    ).mappings()
    return financial_json([dict(row) for row in rows])


@router.post("/close/confirm-unpaid")
def confirm_unpaid_at_close(
    session: DB,
    user: FinanceWriter,
    request: Request,
    data: CompleteCoverage,
    month: date,
    company: Company,
    currency: Currency,
):
    month_check(month)
    locked = {
        i.id: i
        for i in session.scalars(
            select(Invoice)
            .where(
                Invoice.accounting_period == month,
                Invoice.company_code == company,
                Invoice.currency == currency,
            )
            .order_by(Invoice.id)
            .with_for_update()
        )
    }
    summary = close_data(session, user, month, company, currency, limit=0)
    if summary["fingerprint"] != data.fingerprint:
        raise HTTPException(
            409, "Cambió la lista de facturas. Revisa los saldos antes de confirmar"
        )
    unknown = {
        r["id"]
        for r in invoice_rows(session, month, company, currency, "month")
        if r["status"] == "UNVERIFIED"
    }
    if any(id_ not in locked for id_ in unknown):
        raise HTTPException(409, "Se agregó una factura durante la revisión. Actualiza el cierre")
    history = defaultdict(list)
    for entry in session.scalars(
        select(InvoicePayment)
        .where(InvoicePayment.invoice_id.in_(unknown))
        .order_by(InvoicePayment.as_of)
    ):
        history[entry.invoice_id].append(entry)
    confirmation = PaymentConfirmation(
        as_of=month.replace(day=monthrange(month.year, month.month)[1]),
        paid_amount=ZERO,
        evidence=data.evidence,
    )
    periods = set()
    for id_ in sorted(unknown):
        store_confirmation(
            session,
            user,
            request,
            locked[id_],
            history[id_],
            confirmation,
            periods,
            source={"kind": "ALL_PAID_WEEKS_REVIEWED", "month": month},
        )
    commit(session)
    return {"saved": len(unknown)}


@router.post("/invoices/{invoice_id}")
def confirm_payment(
    invoice_id: UUID, data: PaymentConfirmation, session: DB, user: FinanceWriter, request: Request
):
    invoice = session.scalar(select(Invoice).where(Invoice.id == invoice_id).with_for_update())
    if invoice is None:
        raise HTTPException(404, "Factura no encontrada")
    history = list(
        session.scalars(
            select(InvoicePayment)
            .where(InvoicePayment.invoice_id == invoice.id)
            .order_by(InvoicePayment.as_of)
        )
    )
    changed = store_confirmation(session, user, request, invoice, history, data, set())
    commit(session)
    return {"changed": changed}


@router.get("/worksheet")
def payment_worksheet(
    session: DB,
    user: FinanceWriter,
    month: date,
    company: Company,
    currency: Currency,
    scope: Scope = "month",
):
    rows = [HEADERS]
    for row in invoice_rows(session, month, company, currency, scope):
        rows.append([company, row["supplier"], row["folio"], currency, row["amount"]])
    return Response(
        simple_workbook("Pagos", rows),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": f'attachment; filename="Pagos-{month:%Y-%m}-{currency}.xlsx"'
        },
    )


@router.post("/worksheet")
def import_payments(
    session: DB,
    user: FinanceWriter,
    request: Request,
    company: Company,
    currency: Currency,
    content: Annotated[bytes, Body(media_type="application/octet-stream")],
):
    try:
        records = read_payments(content)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    keys = {record[3] for record in records}
    # Only lock candidate invoices, always in the same order as other payment imports.
    invoices = defaultdict(list)
    statement = (
        select(Invoice, Supplier.legal_name, Supplier.code)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(
            Invoice.company_code == company,
            Invoice.currency == currency,
            Invoice.invoice_number_normalized.in_(keys),
        )
        .order_by(Invoice.id)
        .with_for_update(of=Invoice)
    )
    for invoice, name, code in session.execute(statement):
        for supplier in {normalized(name), normalized(code)}:
            invoices[(supplier, invoice.invoice_number_normalized)].append(invoice)
    selected = []
    for number, row_company, supplier, folio, row_currency, data in records:
        matches = invoices[(supplier, folio)]
        if row_company != normalized(company) or row_currency != currency or len(matches) != 1:
            raise HTTPException(
                422,
                f"Fila {number}: revisa empresa, moneda, proveedor y folio. Deben identificar una sola factura registrada",
            )
        selected.append((number, matches[0], data))
    history = defaultdict(list)
    ids = {invoice.id for _, invoice, _ in selected}
    for entry in session.scalars(
        select(InvoicePayment)
        .where(InvoicePayment.invoice_id.in_(ids))
        .order_by(InvoicePayment.as_of)
    ):
        history[entry.invoice_id].append(entry)
    saved, open_months = 0, set()
    for number, invoice, data in sorted(selected, key=lambda row: (row[1].id, row[2].as_of)):
        try:
            saved += store_confirmation(
                session, user, request, invoice, history[invoice.id], data, open_months
            )
        except HTTPException as exc:
            raise HTTPException(exc.status_code, f"Fila {number}: {exc.detail}") from None
    commit(session)
    return {"saved": saved, "unchanged": len(records) - saved}
