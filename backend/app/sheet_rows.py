"""Spreadsheet row positions are presentation metadata, not financial records."""

from sqlalchemy import case, false, func, select, true

from app.locking import lock_rows, lock_transaction
from app.models import Shipment

POSITION = "sheet_position"
REMOVED = "sheet_removed"
MAX_POSITION = 100_000


def active_sheet():
    return func.coalesce(Shipment.source_metadata[REMOVED].as_boolean(), false()) == false()


def sheet_order():
    position = Shipment.source_metadata[POSITION].as_integer()
    excel = Shipment.source_metadata["master_import"]
    imported = excel["excel_format"].as_integer() == 1
    appended = Shipment.source_metadata["sheet_append"].as_boolean() == true()
    return (
        case((position.is_not(None), 0), else_=1),
        position,
        case((imported, 1), (appended, 2), else_=0),
        case((imported, excel["filename"].as_string())),
        case((imported, excel["sheet"].as_string())),
        case((imported, excel["row"].as_integer())),
        case((appended, Shipment.reference_sequence)),
    )


def lock_sheet(session, owner_id):
    lock_transaction(session.connection(), owner_id.int & ((1 << 63) - 1))


def sheet_records(session, owner_id, *, lock=False):
    statement = (
        select(Shipment)
        .where(Shipment.owner_id == owner_id, active_sheet())
        .order_by(
            *sheet_order(),
            Shipment.created_at.desc(),
            case((Shipment.reference_sequence.is_(None), 1), else_=0),
            Shipment.reference_sequence,
            Shipment.id,
        )
    )
    if lock:
        statement = lock_rows(statement, Shipment).execution_options(populate_existing=True)
    return list(session.scalars(statement))


def sheet_slots(records):
    slots = []
    for row in records:
        pos = (row.source_metadata or {}).get(POSITION)
        if isinstance(pos, int) and len(slots) < pos <= MAX_POSITION:
            slots.extend([None] * (pos - len(slots) - 1))
        slots.append(row)
    return slots


def persist_positions(slots):
    for index, row in enumerate(slots, 1):
        if row is None:
            continue
        metadata = dict(row.source_metadata or {})
        if metadata.get(POSITION) != index:
            row.source_metadata = {**metadata, POSITION: index}
