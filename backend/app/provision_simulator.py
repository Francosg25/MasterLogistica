"""Read-only monthly simulation. A later invoice can validate, never train a suggestion."""

import re
from collections import Counter, defaultdict
from datetime import date, timedelta
from types import SimpleNamespace

from fastapi import APIRouter, HTTPException, Response
from sqlalchemy import case, or_, select

from app.analysts import MASTER_ANALYST_CODES
from app.api import DB, Actor
from app.finance import finance_reader, month_check
from app.models import (
    Invoice,
    InvoiceLine,
    InvoiceLineIdentifier,
    Provision,
    Shipment,
    Supplier,
    User,
)
from app.references import canonical_operation, normalize_reference
from app.sheet_rows import active_sheet
from app.tariff_catalog import catalog
from app.tariff_catalog import router as tariff_router

router = APIRouter(prefix="/api/v1/finance", tags=["Finance"])
router.include_router(tariff_router)
CONCEPTS = ("FREIGHT", "BROKER", "STORAGE")


def norm(value):
    return " ".join((value or "").upper().split())


def pattern(s):
    """Never pool companies, distinct movements or different master carriers."""
    ref = norm(s.reference)
    movement = "movement" if re.search(r"\.\d+$", ref) else "base"
    if re.search(r"-V\d?[IE]\d{2}(?:-|$)", ref):
        movement = "virtual-" + movement
    return (
        norm(s.company),
        norm(canonical_operation(s.operation)),
        norm(s.carrier),
        movement,
        norm(s.origin),
        norm(s.destination),
    )


def simulate(month, shipments, invoices, provisions, unresolved=()):
    """Count one vote per historical shipment and supplier/concept, not per invoice."""
    samples = defaultdict(Counter)
    sizes = Counter()
    by_id = {s.id: s for s in shipments}
    billed = defaultdict(lambda: defaultdict(set))
    later = defaultdict(lambda: defaultdict(set))
    booked = defaultdict(lambda: defaultdict(list))
    pending = set(unresolved)
    duplicates = Counter(
        (s.company, normalize_reference(s.reference)) for s in shipments if s.reference
    )
    for line in invoices:
        s = by_id.get(line.id)
        if not s or s.company != line.company:
            continue
        if not line.period or line.concept not in CONCEPTS:
            if not line.period or line.period <= month:
                pending.add((s.company, normalize_reference(s.reference or "")))
            continue
        dest = later if line.period > month else billed
        if s.ship_date < month and line.period >= month:
            continue
        dest[s.id][line.supplier_id, line.concept, line.supplier].add(line.number)
    for p in provisions:
        if p.period <= month:
            booked[p.id][p.supplier_id, p.concept, p.supplier].append(p)

    def problem(s):
        if not norm(s.reference) or not norm(s.company):
            return "Falta referencia o empresa"
        k = (s.company, normalize_reference(s.reference))
        if duplicates[k] > 1:
            return "Referencia repetida en los masters"
        if k in pending:
            return "Factura sin vínculo, periodo o concepto claro"
        return ""

    for s in shipments:
        if s.ship_date >= month or not billed[s.id] or problem(s):
            continue
        key = pattern(s)
        if not all(key[:3]):
            continue
        for group in (key[:4], key) if all(key[4:]) else (key[:4],):
            sizes[group] += 1
            samples[group].update(billed[s.id].keys())
    result = []
    for s in shipments:
        if not (s.ship_date.year == month.year and s.ship_date.month == month.month):
            continue
        key = pattern(s)
        issue = problem(s)
        group = key if sizes[key] >= 3 else key[:4]
        count = sizes[group] if not issue else 0
        # A weak signal is reviewable, not a presumed obligation.
        suggestions = {
            k: v for k, v in samples[group].items() if count and v >= 2 and v * 5 >= count
        }
        charges = []
        for k in sorted(
            set(suggestions) | set(billed[s.id]) | set(booked[s.id]),
            key=lambda k: (k[1], k[2], str(k[0])),
        ):
            supplier_id, concept, supplier = k
            existing = booked[s.id].get(k, [])
            charges.append(
                dict(
                    supplier=supplier,
                    supplier_id=str(supplier_id),
                    concept=concept,
                    matches=suggestions.get(k, 0),
                    invoices=sorted(billed[s.id].get(k, ())),
                    registered=[
                        dict(
                            amount=str(p.total) if p.total is not None else None,
                            currency=p.currency,
                            draft=p.status == "DRAFT",
                        )
                        for p in existing
                    ],
                    later=sorted(later[s.id].get(k, ())),
                )
            )
        missed = [
            dict(supplier=k[2], concept=k[1], invoices=sorted(numbers))
            for k, numbers in later[s.id].items()
            if k not in suggestions and k not in booked[s.id] and k not in billed[s.id]
        ]
        result.append(
            dict(
                id=str(s.id),
                reference=s.reference or "",
                owner=s.owner,
                company=s.company,
                operation=key[1],
                carrier=s.carrier or "",
                origin=s.origin or "",
                destination=s.destination or "",
                date=s.ship_date,
                weight=str(s.weight) if s.weight else None,
                issue=issue,
                sample=count,
                route_match=len(group) == 6,
                charges=charges,
                missed=missed,
            )
        )
    return result


@router.get("/provisions/simulation")
def preview(month: date, session: DB, user: Actor, response: Response):
    finance_reader(user)
    month_check(month)
    if not 1901 <= month.year <= 9998:
        raise HTTPException(422, "Elige un mes válido")
    response.headers["Cache-Control"] = "no-store"
    start = month.replace(year=month.year - 1)
    end = (month + timedelta(days=32)).replace(day=1)
    eligible = (
        Shipment.ship_date >= start,
        Shipment.ship_date < end,
        active_sheet(),
        Shipment.status != "CANCELLED",
        User.analyst_code.in_(MASTER_ANALYST_CODES.values()),
    )
    base = (
        select(
            Shipment.id,
            Shipment.reference_raw.label("reference"),
            Shipment.company_code.label("company"),
            Shipment.operation_code.label("operation"),
            Shipment.origin,
            Shipment.destination,
            Shipment.ship_date,
            Shipment.weight_kg.label("weight"),
            Shipment.carrier_broker_name,
            Supplier.legal_name,
            User.display_name.label("owner"),
        )
        .join(User, User.id == Shipment.owner_id)
        .outerjoin(Supplier, Supplier.id == Shipment.carrier_broker_id)
        .where(*eligible)
        .order_by(Shipment.ship_date, Shipment.reference_raw, Shipment.id)
    )
    shipments = [
        SimpleNamespace(**r, carrier=r.legal_name or r.carrier_broker_name)
        for r in session.execute(base).mappings()
    ]
    scope = select(Shipment.id).join(User, User.id == Shipment.owner_id).where(*eligible)
    current = scope.where(Shipment.ship_date >= month)
    valid = (Invoice.status.not_in(("CANCELLED", "REJECTED")), InvoiceLine.net_amount > 0)
    inv = (
        select(
            InvoiceLine.shipment_id.label("id"),
            Invoice.supplier_id,
            InvoiceLine.charge_code.label("concept"),
            Invoice.accounting_period.label("period"),
            Invoice.company_code.label("company"),
            Invoice.invoice_number_raw.label("number"),
            Supplier.legal_name.label("supplier"),
        )
        .select_from(InvoiceLine)
        .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
        .join(Supplier, Supplier.id == Invoice.supplier_id)
        .where(*valid, InvoiceLine.shipment_id.in_(scope))
    )
    unlinked = (
        select(Invoice.company_code, InvoiceLineIdentifier.normalized_value)
        .select_from(InvoiceLineIdentifier)
        .join(InvoiceLine, InvoiceLine.id == InvoiceLineIdentifier.invoice_line_id)
        .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
        .where(
            *valid,
            InvoiceLine.shipment_id.is_(None),
            InvoiceLineIdentifier.kind == "REFERENCE",
            or_(Invoice.accounting_period <= month, Invoice.accounting_period.is_(None)),
        )
    )
    prov = (
        select(
            Provision.shipment_id.label("id"),
            Provision.supplier_id,
            Provision.charge_code.label("concept"),
            Provision.month_accrued.label("period"),
            Provision.total_amount.label("total"),
            Provision.currency,
            case(
                ((Provision.status == "CANCELLED") & Provision.approved_at.is_(None), "DRAFT"),
                else_=Provision.status,
            ).label("status"),
            Supplier.legal_name.label("supplier"),
        )
        .join(Supplier, Supplier.id == Provision.supplier_id)
        .where(
            Provision.shipment_id.in_(current),
            Provision.month_accrued <= month,
            or_(Provision.status != "CANCELLED", Provision.terminal_period > month),
        )
    )
    return dict(
        month=month,
        history_from=start,
        catalog=catalog(session),
        items=simulate(
            month,
            shipments,
            session.execute(inv).all(),
            session.execute(prov).all(),
            session.execute(unlinked).all(),
        ),
    )
