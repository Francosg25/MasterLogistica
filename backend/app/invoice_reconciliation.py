"""Preview and apply pending invoice lines in a single accounting period."""

import hashlib
import json
from collections import Counter, defaultdict
from datetime import date
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select

from app.api import DB, Actor
from app.finance import (
    INVOICE_PRIORITY,
    ZERO,
    FinanceWriter,
    InvoiceListQuery,
    applied,
    commit,
    finance_reader,
    financial_json,
    id_matches,
    invoice_line_reference,
    invoice_list_statement,
    last_invoice_period,
    lock_shipments,
    match_invoice,
    matching_provisions,
    month_check,
    released,
)
from app.foundry_review import ReviewCounts, configured, explain_counts
from app.locking import lock_rows
from app.models import (
    AccountingPeriod,
    Invoice,
    InvoiceLine,
    InvoiceLineIdentifier,
    Provision,
    Shipment,
    ShipmentIdentifier,
    Supplier,
)
from app.models import ReconciliationAllocation as Allocation
from app.references import normalize_reference
from app.settlement_fx import invoice_fx, settlement_amounts

router = APIRouter(prefix="/api/v1/finance", tags=["Finance"])
PENDING_STATUSES = ("RECEIVED", "UNDER_REVIEW")


class BatchSelection(BaseModel):
    from_month: date
    to_month: date
    period_month: date
    supplier_id: UUID | None = None
    reference: Annotated[str, Field(max_length=160)] = ""


class BatchConfirmation(BatchSelection):
    preview_token: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


def period_block(invoice, period, opened, newest):
    if not invoice.accounting_period:
        return "Falta el mes de registro de la factura."
    if period < invoice.accounting_period:
        return "El mes de aplicación es anterior al registro de la factura."
    if not opened:
        return "El mes de aplicación no está abierto."
    if newest and period < newest:
        return f"La factura tiene movimientos en un mes posterior ({newest:%Y-%m})."
    return None


def pending_diagnosis(session, invoice, line, remaining, period, blocked, fx):
    if not line.shipment_id:
        return "La línea no está vinculada a una referencia.", ["reference"]
    if blocked:
        return blocked, ["period"]
    candidates = session.execute(
        matching_provisions(line, invoice.supplier_id)
        .add_columns(
            select(func.max(Allocation.period_month))
            .where(Allocation.provision_id == Provision.id)
            .correlate(Provision)
            .scalar_subquery()
        )
        .where(Provision.status != "CANCELLED")
    ).all()
    if not candidates:
        return "Sin provisión para la misma referencia, proveedor y concepto.", ["provision"]
    issues = {}
    for provision, newest in candidates:
        if provision.status == "DRAFT":
            issues["approval"] = "La provisión compatible está pendiente de aprobación."
            continue
        if provision.status == "CLOSED":
            continue
        balance = provision.total_amount - released(session, provision.id)
        if balance <= 0:
            continue
        if provision.month_accrued > period or (newest and newest > period):
            issues["period"] = "Hay provisiones con saldo en un mes posterior al de aplicación."
            continue
        if provision.currency != invoice.currency and not fx:
            issues["fx"] = "Falta el tipo de cambio para aplicar una provisión en otra moneda."
            continue
        if (
            min(settlement_amounts(balance, remaining, provision.currency, invoice.currency, fx))
            > 0
        ):
            return "Hay saldo compatible disponible. Puedes volver a aplicar esta línea.", ["retry"]
    if issues:
        return " ".join(sorted(issues.values())), sorted(issues)
    return "Saldo insuficiente en las provisiones compatibles.", ["balance"]


def open_application_period(session, period, *, lock=False):
    statement = select(AccountingPeriod.status).where(AccountingPeriod.period_month == period)
    return (
        session.scalar(lock_rows(statement, AccountingPeriod, read=True) if lock else statement)
        == "OPEN"
    )


@router.get("/invoices/{invoice_id}/pending-reasons")
def invoice_pending_reasons(invoice_id: UUID, session: DB, user: Actor):
    finance_reader(user)
    invoice = session.get(Invoice, invoice_id)
    if invoice is None:
        raise HTTPException(404, "Factura no encontrada")
    if invoice.status not in PENDING_STATUSES:
        return {}
    period = invoice.accounting_period
    blocked = period_block(
        invoice,
        period,
        open_application_period(session, period),
        last_invoice_period(session, invoice.id),
    )
    fx = invoice_fx(invoice)
    return {
        str(line.id): pending_diagnosis(session, invoice, line, remaining, period, blocked, fx)[0]
        for line in session.scalars(select(InvoiceLine).where(InvoiceLine.invoice_id == invoice_id))
        if (remaining := line.net_amount - applied(session, line.id)) > 0
    }


def batch_invoice_lines(session, data):
    invoice_ids = (
        invoice_list_statement(
            InvoiceListQuery(
                from_month=data.from_month, to_month=data.to_month, supplier_id=data.supplier_id
            )
        )
        .where(Invoice.status.in_(PENDING_STATUSES))
        .with_only_columns(Invoice.id)
    )
    statement = (
        select(InvoiceLine, invoice_line_reference())
        .outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id)
        .where(InvoiceLine.invoice_id.in_(invoice_ids))
        .order_by(InvoiceLine.line_no, InvoiceLine.id)
    )
    if reference := data.reference.strip():
        key = normalize_reference(reference)
        shipment_alias = select(ShipmentIdentifier.shipment_id).where(
            ShipmentIdentifier.kind == "REFERENCE", ShipmentIdentifier.normalized_value == key
        )
        line_alias = select(InvoiceLineIdentifier.invoice_line_id).where(
            InvoiceLineIdentifier.kind == "REFERENCE", InvoiceLineIdentifier.normalized_value == key
        )
        statement = statement.where(
            or_(
                Shipment.reference_normalized == key,
                InvoiceLine.shipment_id.in_(shipment_alias),
                InvoiceLine.id.in_(line_alias),
            )
        )
    lines = defaultdict(list)
    for line, reference in session.execute(statement):
        lines[line.invoice_id].append((line, reference))
    return lines


def run_batch(session, data, user, request):
    period = month_check(data.period_month)
    opened = open_application_period(session, period, lock=True)
    selected = batch_invoice_lines(session, data)
    lock_shipments(
        session,
        select(InvoiceLine.shipment_id).where(
            id_matches(session, InvoiceLine.invoice_id, selected),
            InvoiceLine.shipment_id.is_not(None),
        ),
    )
    statement = (
        select(Invoice, Supplier.legal_name)
        .join(Supplier, Invoice.supplier_id == Supplier.id)
        .where(id_matches(session, Invoice.id, selected), Invoice.status.in_(PENDING_STATUSES))
        .order_by(*INVOICE_PRIORITY)
    )
    invoices = session.execute(lock_rows(statement, Invoice, of=Invoice))
    rows = []
    totals = defaultdict(lambda: dict(pending_before=ZERO, to_apply=ZERO, pending_after=ZERO))
    for invoice, supplier in invoices:
        lines = [
            (line, reference, remaining)
            for line, reference in selected[invoice.id]
            if (remaining := line.net_amount - applied(session, line.id)) > 0
        ]
        if not lines:
            continue
        version = invoice.row_version
        blocked = period_block(invoice, period, opened, last_invoice_period(session, invoice.id))
        allocations = defaultdict(list)
        if not blocked:
            for movement in match_invoice(
                session,
                invoice,
                period,
                user,
                request,
                batch_lines={line.id for line, _, _ in lines},
            ):
                allocations[movement["line_id"]].append(movement)
        fx = invoice_fx(invoice)
        results = []
        # Equal amounts split across different references are legitimate. Only flag
        # identical charges within the same invoice and linked shipment for review.
        repeated = Counter(
            (line.shipment_id, line.charge_code, line.net_amount)
            for line, _, _ in lines
            if line.shipment_id
        )
        for line, reference, before in lines:
            movements = allocations[line.id]
            amount = sum((move["invoice_amount"] for move in movements), ZERO)
            after = before - amount
            totals[invoice.currency]["pending_before"] += before
            totals[invoice.currency]["to_apply"] += amount
            totals[invoice.currency]["pending_after"] += after
            reason, flags = (
                pending_diagnosis(session, invoice, line, after, period, blocked, fx)
                if after > 0
                else (None, [])
            )
            if repeated[(line.shipment_id, line.charge_code, line.net_amount)] > 1:
                flags.append("repeated")
            results.append(
                dict(
                    id=line.id,
                    reference=reference,
                    concept=line.charge_code,
                    pending_before=before,
                    to_apply=amount,
                    pending_after=after,
                    provisions=movements,
                    reason=reason,
                    flags=flags,
                )
            )
        rows.append(
            dict(
                id=invoice.id,
                row_version=version,
                invoice_number=invoice.invoice_number_raw,
                supplier=supplier,
                currency=invoice.currency,
                lines=results,
            )
        )
    return financial_json(
        dict(
            rows=rows,
            totals=totals,
            period_month=period,
            applicable_invoices=sum(
                any(line["to_apply"] > 0 for line in row["lines"]) for row in rows
            ),
        )
    )


def preview_token(data, user, result):
    selection = data.model_dump(mode="json", exclude={"preview_token"})
    evidence = json.dumps([str(user.id), selection, result], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(evidence.encode()).hexdigest()


@router.post("/invoices/reconcile-batch/preview")
def preview_batch(data: BatchSelection, session: DB, user: FinanceWriter, request: Request):
    # Exercise the real ledger writes, then roll back its balances and audit events.
    # Later invoices in the simulation see the balance left by earlier invoices.
    with session.begin_nested() as transaction:
        result = run_batch(session, data, user, request)
        transaction.rollback()
    return {
        **result,
        "preview_token": preview_token(data, user, result),
        "foundry_available": configured(request.app.state.settings),
    }


@router.post("/invoices/reconcile-batch/explain")
def explain_batch(data: ReviewCounts, user: FinanceWriter, request: Request):
    return {"summary": explain_counts(request.app.state.settings, data)}


@router.post("/invoices/reconcile-batch")
def confirm_batch(data: BatchConfirmation, session: DB, user: FinanceWriter, request: Request):
    result = run_batch(session, data, user, request)
    if not result["applicable_invoices"] or preview_token(data, user, result) != data.preview_token:
        raise HTTPException(
            409, "El resultado cambió. Genera una nueva vista previa antes de aplicar."
        )
    commit(session)
    return result
