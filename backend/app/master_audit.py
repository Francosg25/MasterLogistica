"""Read-only projections of stored master data for the sheet and home page."""

from datetime import UTC, date
from uuid import UUID

from sqlalchemy import select

from app.invoice_excel import invoice_date
from app.models import ReconciliationLog, Supplier


def date_warnings(item, excel):
    """Prefer displayed cells. Ignore blank, ambiguous or unparseable Excel dates."""

    def read(key):
        if key in excel:
            raw = excel[key]
        elif key.startswith("master."):
            name = key[7:]
            raw = (item["master_data"] or {}).get(name, item[name])
        else:
            raw = item[key]
        if isinstance(raw, date):
            return raw
        if isinstance(raw, str):
            raw = raw.strip()
            if raw and ("/" in raw or "-" in raw):
                try:
                    return date.fromisoformat(raw)
                except ValueError:
                    try:
                        return date.fromisoformat(invoice_date(raw))
                    except (ValueError, OverflowError):
                        pass
        return None

    checks = (
        ("ship_date", "delivery_date", "La entrega figura antes del embarque."),
        ("ship_date", "eta", "La llegada estimada figura antes del embarque."),
        (
            "master.actual_departure_port",
            "master.actual_arrival_port",
            "La llegada real a puerto figura antes de la salida real.",
        ),
        (
            "master.etd_origin_port",
            "master.eta_arrival_port",
            "La llegada estimada a puerto figura antes de la salida estimada.",
        ),
    )
    return [
        message
        for start, end, message in checks
        if (first := read(start)) and (last := read(end)) and last < first
    ]


def cell_value(snapshot, key, owner_name):
    excel = snapshot.get("excel_cells") or {}
    if key in excel:
        return excel[key]
    if not key.startswith("master."):
        value = snapshot.get(key)
        if key in ("carrier_broker_id", "shipping_line_id") and not value:
            return snapshot.get(key[:-3] + "_name")
        return value
    field = key[7:]
    data = snapshot.get("master_data") or {}
    if field in data:
        return data[field]
    if not snapshot:
        return None
    if field in {"day", "month", "week", "year"} and snapshot.get("ship_date"):
        day = date.fromisoformat(snapshot["ship_date"])
        jan = day.replace(day=1, month=1)
        week = ((day - jan).days + (jan.weekday() + 1) % 7) // 7 + 1
        return {"week": week, "day": day.day, "month": day.month, "year": day.year}[field]
    return {
        "sec": snapshot.get("reference_sequence"),
        "owner": owner_name,
        "io": snapshot.get("direction") if snapshot.get("direction") in {"I", "O"} else None,
        "damaged_material": {True: "Sí", False: "No"}.get(snapshot.get("damaged_material")),
        "ocean_bl": data.get("transport_document"),
        "pfa_number": snapshot.get("pfa_approval_code"),
    }.get(field)


def cell_history(session, shipment_id, field, owner_name, offset, limit):
    """Return only the requested visible field and fill, never complete snapshots."""
    key = field["key"]
    log = ReconciliationLog
    statement = (
        select(
            log.id,
            log.occurred_at,
            log.event_type,
            log.before_values,
            log.after_values,
            log.evidence,
            log.service_actor,
        )
        .where(
            log.shipment_id == shipment_id,
            log.event_type.in_(
                (
                    "SHIPMENT_CREATED",
                    "SHIPMENT_UPDATED",
                    "SHEET_ROW_RESTORE",
                    "SHEET_ROW_MOVE",
                    "SHEET_ROW_TRANSFER",
                )
            ),
        )
        .order_by(
            log.occurred_at.desc(),
            log.after_values["row_version"].as_integer().desc(),
            log.id.desc(),
        )
    )
    items = []
    count = 0
    for entry in session.execute(statement.execution_options(yield_per=100)):
        old, new = entry.before_values or {}, entry.after_values or {}
        previous, current = (cell_value(snapshot, key, owner_name) for snapshot in (old, new))
        previous, current = (
            str(value) if value is not None else "" for value in (previous, current)
        )
        old_fill, new_fill = (
            (snapshot.get("cell_fills") or {}).get(key) for snapshot in (old, new)
        )
        if previous == current and old_fill == new_fill:
            continue
        if count >= offset:
            when = entry.occurred_at
            if when.tzinfo is None:
                when = when.replace(tzinfo=UTC)
            items.append(
                dict(
                    id=entry.id,
                    occurred_at=when,
                    actor=(entry.evidence or {}).get("actor_name")
                    or entry.service_actor
                    or "Sistema",
                    created=entry.event_type == "SHIPMENT_CREATED",
                    before=previous,
                    after=current,
                    before_fill=old_fill,
                    after_fill=new_fill,
                    before_literal=key in (old.get("excel_cells") or {}),
                    after_literal=key in (new.get("excel_cells") or {}),
                )
            )
            if len(items) > limit:
                break
        count += 1
    # Resolve linked suppliers in one query, leaving literal/manual names intact.
    if field["kind"] == "supplier":
        links = {}
        for event in items:
            for side in ("before", "after"):
                if not event[side + "_literal"]:
                    try:
                        links[event[side]] = UUID(event[side])
                    except ValueError:
                        pass
        if links:
            names = dict(
                session.execute(
                    select(Supplier.id, Supplier.legal_name).where(Supplier.id.in_(links.values()))
                ).all()
            )
            for event in items:
                for side in ("before", "after"):
                    if not event[side + "_literal"]:
                        event[side] = names.get(links.get(event[side]), event[side])
    return {"items": items[:limit], "has_more": len(items) > limit}
