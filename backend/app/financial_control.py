"""Read-only monthly financial control. All money stays in its original currency."""

from calendar import monthrange
from collections import Counter, defaultdict
from datetime import date
from decimal import Decimal
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import BigInteger, cast, func, or_, select

from app.analytics_units import UNASSIGNED, metric_units
from app.finance import ZERO, balance_rows, invoice_line_reference, registered_invoice_reference
from app.models import (
    AccountingPeriod,
    Invoice,
    InvoiceLine,
    InvoiceLineAccount,
    ReconciliationAllocation,
    ReconciliationLog,
    Shipment,
    Supplier,
    User,
)

Queue = Literal[
    "pending",
    "unapplied",
    "partial",
    "unlinked",
    "unprovisioned",
    "repeated",
    "account",
    "aged",
    "live",
]
FINANCE_ROLES = {"FINANCE", "MANAGER", "SUPER_ADMIN"}
CURRENCIES = ("USD", "MXN")
QUEUES = (
    ("pending", "line"),
    ("unapplied", "line"),
    ("partial", "line"),
    ("unlinked", "line"),
    ("unprovisioned", "line"),
    ("repeated", "line"),
    ("account", "line"),
    ("aged", "provision"),
    ("live", "provision"),
)


def invoice_lines(session, month):
    """Same accounting-month and cancellation rules as the existing monthly report."""
    allocation = ReconciliationAllocation
    used = (
        select(
            allocation.invoice_line_id,
            func.sum(allocation.invoice_allocated_amount).label("amount"),
        )
        .where(allocation.period_month <= month)
        .group_by(allocation.invoice_line_id)
        .subquery()
    )
    cancellation = (
        select(func.min(ReconciliationLog.after_values["period_month"].as_string()))
        .where(
            ReconciliationLog.invoice_id == Invoice.id,
            ReconciliationLog.event_type == "INVOICE_CANCELLED",
        )
        .correlate(Invoice)
        .scalar_subquery()
    )
    reference = invoice_line_reference()
    consumed = func.coalesce(used.c.amount, 0)
    # Earlier invoices with their full amount applied cannot contribute to current
    # pending queues. SQLite stores sums as exact text representations of minor units.
    comparison = (
        cast(consumed, BigInteger) if session.get_bind().dialect.name == "sqlite" else consumed
    )
    return session.execute(
        select(
            InvoiceLine.id,
            InvoiceLine.line_no,
            InvoiceLine.shipment_id,
            InvoiceLine.charge_code,
            InvoiceLine.net_amount,
            Invoice.id.label("invoice_id"),
            Invoice.invoice_number_raw.label("invoice_number"),
            Invoice.supplier_id,
            Invoice.currency,
            Invoice.accounting_period.label("month"),
            Invoice.issue_date,
            Supplier.legal_name.label("supplier_name"),
            Shipment.owner_id,
            User.display_name.label("owner_name"),
            Shipment.business_unit,
            Shipment.reference_raw.label("master_reference"),
            registered_invoice_reference().label("invoice_reference"),
            reference.label("reference"),
            InvoiceLineAccount.account_code,
            func.coalesce(used.c.amount, 0).label("applied"),
        )
        .select_from(InvoiceLine)
        .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .outerjoin(Shipment, Shipment.id == InvoiceLine.shipment_id)
        .outerjoin(User, User.id == Shipment.owner_id)
        .outerjoin(InvoiceLineAccount, InvoiceLineAccount.invoice_line_id == InvoiceLine.id)
        .outerjoin(used, used.c.invoice_line_id == InvoiceLine.id)
        .where(
            Invoice.accounting_period <= month,
            Invoice.status != "REJECTED",
            or_(Invoice.status != "CANCELLED", cancellation > month.isoformat()),
            or_(Invoice.accounting_period == month, comparison < InvoiceLine.net_amount),
        )
        .order_by(Invoice.accounting_period, Invoice.id, InvoiceLine.line_no)
    ).mappings()


def split_amount(amount, parts):
    """Match analytics at the ledger's four-decimal precision, including remainders."""
    units = int(amount * 10000)
    share, remainder = divmod(units, parts)
    return [Decimal(share + (i < remainder)).scaleb(-4) for i in range(parts)]


def build_control(session, user, month, balances=None):
    can_read_invoices = user.role in FINANCE_ROLES
    if balances is None:
        balances = balance_rows(session, user, month)
    cutoff = min(date.today(), month.replace(day=monthrange(month.year, month.month)[1]))
    currency_data = {
        c: dict(
            currency=c,
            provisioned=ZERO,
            balance=ZERO,
            invoiced=ZERO,
            applied=ZERO,
            invoice_count=0,
            pending_invoices=0,
        )
        for c in CURRENCIES
    }
    items = {name: [] for name, _ in QUEUES}
    owners = {}
    accounts = defaultdict(lambda: defaultdict(lambda: ZERO))
    units = defaultdict(lambda: defaultdict(lambda: ZERO))

    def owner_data(owner_id, name, currency):
        return owners.setdefault(
            (owner_id, currency),
            dict(
                owner_id=owner_id,
                owner_name=name or "Sin responsable",
                currency=currency,
                live=0,
                aged=0,
                pending=0,
                balance=ZERO,
            ),
        )

    existing = set()
    for b in balances:
        currency = b["currency"]
        if b["status"] != "CANCELLED":
            existing.add((b["shipment_id"], b["supplier_id"], b["charge_code"]))
        if currency not in currency_data or b["status"] == "DRAFT":
            continue
        # Reported provisions use the same opening/new/release/adjustment identity.
        summary = currency_data[currency]
        summary["provisioned"] += b["new_amount"]
        summary["balance"] += b["closing_amount"]
        if b["status"] not in {"OPEN", "PARTIALLY_MATCHED"} or b["closing_amount"] <= 0:
            continue
        origin = b["provision_date"] or b["month_accrued"]
        age = max(0, (cutoff - origin).days)
        item = dict(
            id=b["id"],
            kind="provision",
            shipment_id=b["shipment_id"],
            reference=b["reference"],
            owner_id=b["owner_id"],
            owner_name=b["owner_name"],
            supplier_name=b["supplier_name"],
            concept=b["charge_code"],
            currency=currency,
            amount=b["closing_amount"],
            month=b["month_accrued"],
            date=origin,
            age_days=age,
            approximate_date=b["provision_date"] is None,
        )
        items["live"].append(item)
        owner = owner_data(b["owner_id"], b["owner_name"], currency)
        owner["live"] += 1
        owner["balance"] += b["closing_amount"]
        if age > 60:
            owner["aged"] += 1
            items["aged"].append(item)

    if can_read_invoices:
        rows = list(invoice_lines(session, month))
        # A repeated charge must match the same invoice, reference id, concept and original amount.
        # Equal split lines across distinct references are legitimate.
        repeats = Counter(
            (r["invoice_id"], r["shipment_id"], r["charge_code"], r["net_amount"])
            for r in rows
            if r["shipment_id"] and r["net_amount"] > 0
        )
        seen = defaultdict(set)
        pending_ids = defaultdict(set)
        for r in rows:
            currency = r["currency"]
            if currency not in currency_data:
                continue
            billed, used = r["net_amount"], r["applied"]
            remaining = max(ZERO, billed - used)
            current = r["month"] == month
            summary = currency_data[currency]
            item = dict(
                id=r["id"],
                kind="invoice",
                shipment_id=r["shipment_id"],
                invoice_id=r["invoice_id"],
                invoice_number=r["invoice_number"],
                line_no=r["line_no"],
                reference=r["reference"],
                owner_id=r["owner_id"],
                owner_name=r["owner_name"] or "Sin responsable",
                supplier_name=r["supplier_name"],
                concept=r["charge_code"],
                currency=currency,
                amount=remaining,
                billed=billed,
                applied=used,
                month=r["month"],
                date=r["issue_date"],
                account_code=r["account_code"],
            )
            if current:
                seen[currency].add(r["invoice_id"])
                summary["invoiced"] += billed
                summary["applied"] += used
                accounts[currency][(r["account_code"] or "").strip() or UNASSIGNED] += billed
                bu = metric_units(r["business_unit"], r["invoice_reference"], r["master_reference"])
                for key, share in zip(bu, split_amount(billed, len(bu)), strict=True):
                    units[currency][key] += share
                if not (r["account_code"] or "").strip():
                    items["account"].append({**item, "amount": billed})
                match = (r["invoice_id"], r["shipment_id"], r["charge_code"], billed)
                if repeats[match] > 1:
                    items["repeated"].append({**item, "amount": billed})
            if remaining > 0:
                pending_ids[currency].add(r["invoice_id"])
                items["pending"].append(item)
                items["partial" if used > 0 else "unapplied"].append(item)
                owner_data(r["owner_id"], r["owner_name"], currency)["pending"] += 1
                if not r["shipment_id"]:
                    items["unlinked"].append(item)
                elif (r["shipment_id"], r["supplier_id"], r["charge_code"]) not in existing:
                    items["unprovisioned"].append(item)
        for currency in CURRENCIES:
            currency_data[currency]["invoice_count"] = len(seen[currency])
            currency_data[currency]["pending_invoices"] = len(pending_ids[currency])

    status = session.scalar(
        select(AccountingPeriod.status).where(AccountingPeriod.period_month == month)
    )

    def rank(values, currency):
        return [
            dict(key=k, amount=v)
            for k, v in sorted(values[currency].items(), key=lambda kv: (-kv[1], kv[0]))
        ]

    groups = []
    for currency in CURRENCIES:
        summary = currency_data[currency]
        summary["queues"] = {
            name: dict(
                count=sum(item["currency"] == currency for item in items[name]),
                amount=sum(
                    (item["amount"] for item in items[name] if item["currency"] == currency), ZERO
                ),
            )
            for name, kind in QUEUES
            if can_read_invoices or kind == "provision"
        }
        summary["accounts"] = rank(accounts, currency)
        summary["business_units"] = rank(units, currency)
        summary["owners"] = sorted(
            (owner for (_, c), owner in owners.items() if c == currency),
            key=lambda owner: (
                -owner["pending"],
                -owner["aged"],
                -owner["balance"],
                owner["owner_name"],
            ),
        )
        groups.append(summary)
    return dict(
        month=month,
        age_cutoff=cutoff,
        period_status=status,
        can_read_invoices=can_read_invoices,
        currencies=groups,
    ), items


def review_items(session, user, month, queue, currency, owner, query, limit, offset):
    if queue not in {"aged", "live"} and user.role not in FINANCE_ROLES:
        raise HTTPException(403, "La consulta de facturas requiere permisos de Finanzas o Gerencia")
    _, queues = build_control(session, user, month)
    rows = [r for r in queues[queue] if r["currency"] == currency]
    if owner == "unassigned":
        rows = [r for r in rows if r["owner_id"] is None]
    elif owner:
        try:
            selected = UUID(owner)
        except ValueError:
            raise HTTPException(422, "Responsable inválido") from None
        rows = [r for r in rows if r["owner_id"] == selected]
    if term := query.strip().casefold():
        rows = [
            r
            for r in rows
            if any(
                term in str(r.get(key) or "").casefold()
                for key in (
                    "reference",
                    "invoice_number",
                    "supplier_name",
                    "account_code",
                    "owner_name",
                )
            )
        ]
    rows.sort(key=lambda r: (-r.get("age_days", 0), r["month"], -r["amount"], str(r["id"])))
    return dict(items=rows[offset : offset + limit], total=len(rows), limit=limit, offset=offset)
