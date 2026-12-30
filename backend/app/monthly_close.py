"""Preview monthly open costs and book verified additions through the existing ledger."""

import hashlib
import json
import re
from collections import Counter, defaultdict
from datetime import date
from decimal import Decimal
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Body, HTTPException, Request, Response
from pydantic import Field, ValidationError
from sqlalchemy import func, or_, select, true

from app.analysts import MASTER_ANALYST_CODES
from app.api import DB, Actor
from app.close_allocation import (
    decimal_amount,
    distribute,
    read_weights,
    read_working,
    validate_weights,
)
from app.finance import (
    FinanceWriter,
    balance_rows,
    commit,
    ensure_period,
    finance_reader,
    financial_json,
    id_matches,
    lock_shipments,
    month_check,
    register_provisions,
    released,
)
from app.invoice_excel import account_number, money, normalized
from app.models import (
    AccountingPeriod,
    Invoice,
    InvoiceLine,
    InvoiceLineAccount,
    InvoiceLineIdentifier,
    Provision,
    ReconciliationAllocation,
    ReconciliationLog,
    Shipment,
    Supplier,
    User,
)
from app.references import OPERATIONS, canonical_operation, normalize_reference
from app.schemas import Money, ProvisionCreate, Schema
from app.sheet_rows import active_sheet

router = APIRouter(prefix="/api/v1/finance/monthly-close", tags=["Finance"])
D = Decimal
ZERO = D(0)
CONCEPTS = {"FREIGHT", "BROKER", "STORAGE"}


class Adjustment(Schema):
    supplier_id: UUID | None = None
    concept: Literal["FREIGHT", "BROKER", "STORAGE"] | None = None
    account: str = Field(default="", pattern=r"^[0-9]{0,40}$")
    amount: Money | None = None
    exclude: bool = False
    note: str = Field(default="", max_length=240)


class WorkingLine(Schema):
    row: int
    reference: str
    company: str
    supplier: str
    unit: str
    amount: Money | None
    account: str


class Selection(Schema):
    month: date
    fx: Decimal | None = Field(default=None, gt=0, le=100000, decimal_places=10)
    weights: dict[str, dict[str, Decimal]] = Field(default_factory=dict, max_length=2)
    working: list[WorkingLine] = Field(default_factory=list, max_length=10000)
    edits: dict[str, Adjustment] = Field(default_factory=dict, max_length=10000)


class Confirmation(Selection):
    token: str = Field(pattern="^[a-f0-9]{64}$")


@router.post("/read")
def read(
    kind: Literal["weights", "working"],
    month: date,
    user: Actor,
    response: Response,
    content: bytes = Body(media_type="application/octet-stream", max_length=10485760),
):
    finance_reader(user)
    month_check(month)
    response.headers["Cache-Control"] = "no-store"
    try:
        return financial_json(
            read_weights(content, month) if kind == "weights" else read_working(content)
        )
    except (ValueError, ArithmeticError) as exc:
        raise HTTPException(422, str(exc)) from None


def value(raw):
    text = str(raw or "").strip().replace("$", "").strip()
    if not re.fullmatch(r"(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?", text):
        return None
    try:
        return money(text)
    except ValueError:
        return None


def key(company, ref):
    return normalized(company), normalize_reference(ref or "")


def indexes(session, month):
    suppliers = {
        s.id: s for s in session.scalars(select(Supplier).where(Supplier.is_active == true()))
    }
    aliases = defaultdict(set)
    for s in suppliers.values():
        for name in (s.legal_name, s.code):
            if name:
                aliases[normalized(name)].add(s.id)
    bills = defaultdict(list)
    latest = (
        select(
            ReconciliationAllocation.invoice_line_id.label("line"),
            func.max(ReconciliationAllocation.period_month).label("period"),
        )
        .group_by(ReconciliationAllocation.invoice_line_id)
        .subquery()
    )
    valid = Invoice.status.not_in(("CANCELLED", "REJECTED"))
    stmt = (
        select(
            InvoiceLine.shipment_id,
            InvoiceLine.charge_code,
            InvoiceLine.net_amount,
            InvoiceLine.tax_amount,
            InvoiceLineAccount.account_code,
            Invoice.supplier_id,
            Invoice.company_code,
            Invoice.invoice_number_raw,
            Invoice.accounting_period,
            Invoice.currency,
            Invoice.status,
            latest.c.period,
        )
        .select_from(InvoiceLine)
        .join(Invoice, InvoiceLine.invoice_id == Invoice.id)
        .outerjoin(InvoiceLineAccount, InvoiceLineAccount.invoice_line_id == InvoiceLine.id)
        .outerjoin(latest, latest.c.line == InvoiceLine.id)
        .where(valid, InvoiceLine.shipment_id.is_not(None))
        .order_by(InvoiceLine.id)
    )
    for row in session.execute(stmt):
        bills[row.shipment_id].append(row)
    unlinked = set(
        session.execute(
            select(Invoice.company_code, InvoiceLineIdentifier.normalized_value)
            .select_from(InvoiceLineIdentifier)
            .join(InvoiceLine, InvoiceLine.id == InvoiceLineIdentifier.invoice_line_id)
            .join(Invoice, InvoiceLine.invoice_id == Invoice.id)
            .where(
                valid,
                InvoiceLineIdentifier.kind == "REFERENCE",
                InvoiceLine.shipment_id.is_(None),
                or_(Invoice.accounting_period <= month, Invoice.accounting_period.is_(None)),
            )
        )
    )
    return suppliers, aliases, bills, unlinked


def prior_rows(session, user, data, masters, bills):
    balances = [r for r in balance_rows(session, user, data.month) if r["closing_amount"] > 0]
    ids = [r["id"] for r in balances]
    source = (
        {
            pid: info or {}
            for pid, info in session.execute(
                select(ReconciliationLog.provision_id, ReconciliationLog.after_values).where(
                    ReconciliationLog.event_type == "PROVISION_CREATED",
                    id_matches(session, ReconciliationLog.provision_id, ids),
                )
            )
        }
        if ids
        else {}
    )
    missing = {r["shipment_id"] for r in balances if r["shipment_id"] not in masters}
    if missing:
        masters.update(
            {
                s.id: s
                for s in session.scalars(
                    select(Shipment).where(id_matches(session, Shipment.id, missing))
                )
            }
        )
    folios = defaultdict(set)
    if ids:
        allocations = (
            select(ReconciliationAllocation.provision_id, Invoice.invoice_number_raw)
            .select_from(ReconciliationAllocation)
            .join(InvoiceLine, InvoiceLine.id == ReconciliationAllocation.invoice_line_id)
            .join(Invoice, Invoice.id == InvoiceLine.invoice_id)
            .where(
                id_matches(session, ReconciliationAllocation.provision_id, ids),
                ReconciliationAllocation.period_month <= data.month,
            )
            .group_by(ReconciliationAllocation.provision_id, Invoice.invoice_number_raw, Invoice.id)
            .having(func.sum(ReconciliationAllocation.provision_release_amount) > 0)
        )
        for pid, number in session.execute(allocations):
            folios[pid].add(number)
    rows = []
    for b in balances:
        s = masters[b["shipment_id"]]
        info = source.get(b["id"], {}).get("monthly_close", {})
        op = canonical_operation(s.operation_code)
        flow = info.get("flow") or OPERATIONS.get(op, (None, None, s.direction))[2]
        original = info.get("original") or normalized(s.business_unit)
        unit = info.get("unit") or original
        account = info.get("account") or ""
        mult = 1 if b["currency"] == "USD" else data.fx
        reason = "" if mult else "Falta el tipo de cambio para el saldo en MXN."
        if unit == "M00" or not unit:
            reason = "Verifica la BU de origen de la provisión registrada."
        if not account:
            account = (
                unique(
                    {
                        r.account_code
                        for r in bills[s.id]
                        if r.supplier_id == b["supplier_id"]
                        and r.charge_code == b["charge_code"]
                        and r.account_code
                        and r.accounting_period
                        and r.accounting_period <= data.month
                    }
                )
                or ""
            )
        if not account:
            reason = (reason + " Verifica la cuenta de la provisión registrada.").strip()
        rows.append(
            dict(
                key=str(b["id"]),
                master_unit=info.get("master_unit", original),
                reference=b["reference"] or "",
                company=b["company_code"],
                owner=b["owner_name"],
                date=b["provision_date"] or b["month_accrued"],
                operation=op,
                flow=flow,
                carrier=b["supplier_name"],
                supplier=b["supplier_name"],
                supplier_id=b["supplier_id"],
                concept=b["charge_code"],
                original=original,
                unit=unit,
                account=account,
                currency=info.get("currency") or b["currency"],
                amount=info.get("amount") or b["total_amount"],
                usd=decimal_amount(b["total_amount"] / mult) if mult else None,
                balance=decimal_amount(b["closing_amount"] / mult) if mult else None,
                billed=decimal_amount((b["total_amount"] - b["closing_amount"]) / mult)
                if mult
                else None,
                state="booked",
                reason=reason,
                source="Arrastre" if b["month_accrued"] < data.month else "Registrada",
                invoices=sorted(folios[b["id"]]),
                work_row=info.get("work_row") if b["month_accrued"] == data.month else None,
                distribution=info.get("distribution") if b["month_accrued"] == data.month else None,
                note=info.get("note", ""),
            )
        )
    return rows


def unique(values):
    return next(iter(values)) if len(values) == 1 else None


def candidate(s, owner, data, context):
    suppliers, aliases, bills, unlinked, counts, working, booked = context
    op = canonical_operation(s.operation_code)
    delivery = owner.analyst_code == MASTER_ANALYST_CODES["DENI"] and op in ("SI", "SE")
    when = s.delivery_date if delivery else s.ship_date
    missing_delivery = delivery and not when
    scope = when or s.ship_date
    if not scope or scope.replace(day=1) != data.month:
        return
    md = s.master_data or {}
    uid = str(s.id)
    edit = data.edits.get(uid, Adjustment())
    ref = s.reference_raw or ""
    company = s.company_code
    ident = key(company, ref)
    carrier = s.carrier_broker_name or ""
    sid = edit.supplier_id or s.carrier_broker_id or unique(aliases[normalized(carrier)])
    work = working.get(ident, [])
    # A unique account worksheet row can resolve the short carrier label only
    # when its full name matches exactly one active supplier. Never fuzzy-match.
    if not sid and len(work) == 1:
        sid = unique(aliases[normalized(work[0].supplier)])
    supplier = suppliers.get(sid)
    if supplier and not carrier:
        carrier = supplier.legal_name
    flow = OPERATIONS.get(op, (None, None, s.direction))[2]
    original = normalized(s.business_unit)
    reasons = []
    if missing_delivery:
        reasons.append("Falta la fecha de entrega marítima.")
    if not ref or not company or not op or flow not in ("I", "O"):
        reasons.append("Completa referencia, empresa y tipo de operación en el master.")
    if counts[ident] > 1:
        reasons.append("Referencia repetida en la misma empresa.")
    if ident in unlinked:
        reasons.append("Hay una factura sin vincular a esta referencia.")
    if not supplier:
        reasons.append("Elige un proveedor activo.")
    lines = [r for r in bills[s.id] if r.company_code == company and r.supplier_id == sid]
    current = [r for r in lines if r.accounting_period and r.accounting_period <= data.month]
    concept = edit.concept or unique({r.charge_code for r in current if r.charge_code in CONCEPTS})
    if not concept:
        reasons.append("Indica el servicio del proveedor.")
    if any(not r.accounting_period or not r.charge_code for r in lines):
        reasons.append("Hay una factura sin periodo o concepto.")
    matched = [r for r in current if r.charge_code == concept]
    if any(r.currency != "USD" for r in matched):
        reasons.append("Revisa la factura en moneda de origen en Conciliación.")
    if any(r.tax_amount for r in matched):
        reasons.append("Revisa el IVA separado antes de conciliar la captura manual.")
    if any(r.period or r.status == "APPROVED" for r in matched):
        reasons.append("La factura ya tiene movimientos. Revisa el historial.")
    if any(
        r.charge_code == concept and r.accounting_period and r.accounting_period > data.month
        for r in lines
    ):
        reasons.append("Hay facturas posteriores. Revisa el corte antes de registrar.")
    # Consolidated USD AMOUNT is already gross, split at import. Never split twice.
    billed = sum((r.net_amount + r.tax_amount for r in matched if r.currency == "USD"), ZERO)
    cur = normalized(md.get("currency"))
    raw = value(md.get("amount"))
    rate = 1 if cur == "USD" else data.fx if cur == "MXN" else None
    usd = decimal_amount(raw / rate) if raw is not None and rate else None
    hit = unique(
        [
            w
            for w in work
            if normalized(w.supplier)
            in {normalized(carrier), normalized(supplier.legal_name) if supplier else ""}
        ]
    )
    if data.working and not hit and not edit.note:
        reasons.append("Sin coincidencia única en HT MASTER. Valida el importe y agrega un motivo.")
    master_unit = original
    if hit and hit.unit != original:
        if (
            not (hit.unit == "M00" and len(set(re.findall(r"M[0-9]{2}", original))) > 1)
            and not edit.note
        ):
            reasons.append(
                "La BU de HT MASTER difiere del master. Confirma la BU de trabajo con un motivo."
            )
        original = hit.unit
    if not re.fullmatch(r"M[0-9]{2}", original):
        reasons.append("Revisa la BU en el master.")
    work_amount = hit.amount if hit else None
    extra = normalized(md.get("extra_charges"))
    extra_amount = value(extra)
    verified_extra = bool(
        extra_amount
        and raw
        and rate
        and work_amount
        and abs(decimal_amount((raw + extra_amount) / rate) - work_amount) <= D("0.01")
    )
    if hit and work_amount is None and not edit.note:
        reasons.append("Falta el importe de trabajo. Valida la fila.")
    if (
        work_amount is not None
        and not verified_extra
        and (usd is None or abs(work_amount - usd) > D("0.01"))
        and not edit.note
    ):
        reasons.append(
            "El importe de trabajo difiere del master. Confirma el ajuste con un motivo."
        )
    if (
        not edit.note
        and extra not in ("", "NA", "N/A", "-")
        and extra_amount != ZERO
        and not verified_extra
    ):
        reasons.append("Valida los cargos extra. Ajusta la base si corresponde y agrega un motivo.")
    if not edit.note and (edit.amount is not None or edit.exclude):
        reasons.append("Indica el motivo del ajuste o la exclusión.")
    amount = (
        edit.amount if edit.amount is not None else work_amount if work_amount is not None else usd
    )
    if raw is None and not edit.note:
        reasons.append("El master no tiene un Amount válido.")
    if not amount or amount <= 0 or amount >= D("1e14"):
        reasons.append("Revisa Amount, moneda y tipo de cambio.")
    if not rate and not (edit.amount and edit.note):
        reasons.append("Indica moneda y tipo de cambio.")
    balance = max(ZERO, (amount or ZERO) - billed)
    account = (
        edit.account
        or (account_number(hit.account) if hit else None)
        or unique({r.account_code for r in matched if r.account_code})
        or ""
    )
    if amount and billed > amount:
        reasons.append("El total facturado supera la base. Verifica la diferencia.")
    if (
        not edit.account
        and hit
        and hit.account
        and any(r.account_code and r.account_code != hit.account for r in matched)
    ):
        reasons.append("Hay cuentas distintas en HT MASTER y la factura. Confirma la cuenta.")
    if not account and balance:
        reasons.append("Falta el número de cuenta.")
    if original == "M00" and not data.weights and balance:
        reasons.append("Carga los porcentajes de M00.")
    if (s.id, sid, concept) in booked or (s.id in booked and (not sid or not concept)):
        if hit:
            booked.add(("work", hit.row))
        return
    if edit.exclude and edit.note:
        state = "excluded"
        reasons = [edit.note]
    elif reasons:
        state = "review"
    elif not balance:
        state = "covered"
    else:
        state = "ready"
    return dict(
        key=uid,
        master_unit=master_unit,
        reference=ref,
        company=company,
        owner=owner.display_name,
        date=when,
        operation=op,
        flow=flow,
        carrier=carrier,
        supplier=supplier.legal_name if supplier else carrier,
        supplier_id=supplier.id if supplier else None,
        concept=concept,
        original=original,
        unit=original,
        account=account,
        currency=cur,
        amount=raw,
        extra=md.get("extra_charges"),
        usd=amount,
        billed=billed,
        balance=balance,
        state=state,
        reason=" ".join(reasons),
        source="Entrega" if delivery else "Embarque",
        invoices=[r.invoice_number_raw for r in matched],
        note=edit.note,
        work_row=hit.row if hit else None,
    )


def plan(session, user, data):
    month_check(data.month)
    if not 1901 <= data.month.year <= 9998:
        raise HTTPException(422, "Selecciona un año válido.")
    if data.weights:
        try:
            validate_weights(data.weights)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
    working = defaultdict(list)
    for line in data.working:
        working[key(line.company, line.reference)].append(line)
    suppliers, aliases, bills, unlinked = indexes(session, data.month)
    booked = set()
    for shipment, supplier, concept in session.execute(
        select(Provision.shipment_id, Provision.supplier_id, Provision.charge_code)
    ):
        booked.update([shipment, (shipment, supplier, concept)])
    # Count duplicates across the five masters, including movements in other months.
    visible = (
        active_sheet(),
        Shipment.status != "CANCELLED",
        User.analyst_code.in_(MASTER_ANALYST_CODES.values()),
    )
    counts = Counter(
        key(c, r)
        for c, r in session.execute(
            select(Shipment.company_code, Shipment.reference_raw)
            .join(User, User.id == Shipment.owner_id)
            .where(*visible)
        )
    )
    context = suppliers, aliases, bills, unlinked, counts, working, booked
    end = date(data.month.year + int(data.month.month == 12), data.month.month % 12 + 1, 1)
    stmt = (
        select(Shipment, User)
        .join(User, User.id == Shipment.owner_id)
        .where(
            *visible,
            or_(
                Shipment.ship_date.between(data.month, end),
                Shipment.delivery_date.between(data.month, end),
            ),
        )
        .order_by(Shipment.reference_raw, Shipment.id)
    )
    masters = {}
    rows = []
    for s, owner in session.execute(stmt):
        masters[s.id] = s
        row = candidate(s, owner, data, context)
        if row:
            rows.append(row)
    rows.extend(prior_rows(session, user, data, masters, bills))
    linked = {r.get("work_row") for r in rows}
    unused = 0
    for i, w in enumerate(data.working):
        if w.row in linked or ("work", w.row) in booked:
            continue
        unused += 1
        # Make missing links visible and exportable, without adding orphan
        # shipments or duplicating a cancelled/previously booked cost.
        rows.append(
            dict(
                key=f"work-{i}",
                reference=w.reference,
                company=w.company,
                owner="HT MASTER",
                carrier=w.supplier,
                supplier=w.supplier,
                supplier_id=None,
                concept=None,
                operation="",
                flow="",
                original=w.unit,
                master_unit="",
                unit=w.unit,
                date=None,
                source="HT MASTER",
                state="review",
                account=w.account,
                currency="USD",
                amount=w.amount,
                usd=w.amount,
                billed=None,
                balance=None,
                reason="Sin vínculo único a un alta del mes. Revisa el master, la fecha y los registros previos.",
                invoices=[],
                note="",
                work_row=w.row,
                unlinked=True,
            )
        )
    ready = [r for r in rows if r["state"] == "ready"]
    existing = [r for r in rows if r["state"] == "booked"]
    groups = distribute(rows, data.weights)
    archived = {}
    for row in existing:
        dist = row.pop("distribution", None)
        if dist:
            archived[dist["batch"], dist["account"], dist["company"], dist["flow"]] = dist
    groups.extend(archived.values())
    period = session.get(AccountingPeriod, data.month)
    later_closed = session.scalar(
        select(AccountingPeriod.period_month)
        .where(AccountingPeriod.status == "CLOSED", AccountingPeriod.period_month > data.month)
        .limit(1)
    )
    added = sum((r["balance"] for r in ready), ZERO)
    carried = sum((r["balance"] or ZERO for r in existing), ZERO)
    result = financial_json(
        dict(
            month=data.month,
            locked=bool(later_closed or (period and period.status != "OPEN")),
            rows=rows,
            groups=groups,
            ready=len(ready),
            added=added,
            carried=carried,
            total=added + carried,
            review=sum(
                r["state"] == "review" or (r["state"] == "booked" and bool(r["reason"]))
                for r in rows
            ),
            missing=sum(r["balance"] is None for r in existing),
            unused=unused,
        )
    )
    snapshot = json.dumps([result, data.model_dump(mode="json", exclude={"token"})], sort_keys=True)
    result["token"] = hashlib.sha256(snapshot.encode()).hexdigest()
    return result, ready


@router.post("/preview")
def preview(data: Selection, user: Actor, session: DB, response: Response):
    finance_reader(user)
    response.headers["Cache-Control"] = "no-store"
    return plan(session, user, data)[0]


def verify(session, user, data):
    result, ready = plan(session, user, data)
    if result["token"] != data.token:
        raise HTTPException(409, "Los datos cambiaron. Vuelve a calcular antes de continuar.")
    return result, ready


@router.post("/confirm", status_code=201)
def confirm(data: Confirmation, user: FinanceWriter, session: DB, request: Request):
    ensure_period(session, user, request, data.month)
    initial, ready = verify(session, user, data)
    if initial["locked"]:
        raise HTTPException(409, "Hay un periodo posterior cerrado. Elige otro mes.")
    if not ready:
        raise HTTPException(409, "No hay altas listas para registrar.")
    lock_shipments(session, [UUID(r["key"]) for r in ready])
    session.expire_all()
    result, ready = verify(session, user, data)
    distributions = {
        (g["company"], g["account"], g["flow"]): dict(g, batch=data.token)
        for g in result["groups"]
        if not g.get("batch")
    }
    entries = []
    for r in ready:
        try:
            values = ProvisionCreate(
                shipment_id=r["key"],
                supplier_id=r["supplier_id"],
                charge_code=r["concept"],
                provision_date=r["date"],
                amount=r["usd"],
                extra_charges=ZERO,
                currency="USD",
            )
        except ValidationError:
            raise HTTPException(422, "Verifica los importes antes de registrar.") from None
        info = {
            k: r[k]
            for k in (
                "account",
                "unit",
                "original",
                "master_unit",
                "flow",
                "amount",
                "currency",
                "note",
                "work_row",
                "invoices",
            )
        }
        if r["original"] == "M00":
            info["distribution"] = distributions[r["company"], r["account"], r["flow"]]
        info.update(
            fx=data.fx, weights=data.weights.get(r["flow"]) if r["original"] == "M00" else None
        )
        entries.append((values, r["company"], dict(monthly_close=financial_json(info))))
    created = register_provisions(session, user, request, entries)
    for saved, line in zip(created, ready, strict=True):
        if saved.total_amount - released(session, saved.id) != line["balance"]:
            raise HTTPException(
                409,
                "La conciliación cambió el saldo previsto. Revisa las facturas y vuelve a calcular.",
            )
    commit(session)
    return dict(imported=len(created), period_month=data.month, pending=result["review"])


@router.post("/export")
def export(data: Confirmation, user: Actor, session: DB):
    from app.close_report import workbook

    finance_reader(user)
    result, _ = verify(session, user, data)
    return Response(
        workbook(result),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Cache-Control": "no-store",
            "Content-Disposition": f'attachment; filename="Provisiones_{data.month:%Y-%m}.xlsx"',
        },
    )
