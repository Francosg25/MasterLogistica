from dataclasses import asdict
from datetime import date
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import BigInteger, case, cast, func, or_, select, true, try_cast
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.orm.exc import StaleDataError

from app.analysts import MASTER_ANALYST_CODES
from app.auth import (
    admin_user,
    can_edit_masters,
    consolidated,
    current_user,
    master_writer,
    operational_user,
)
from app.catalogs import COMPANY_CODES
from app.db import get_session
from app.locking import lock_rows, lock_transaction
from app.master_audit import cell_history
from app.master_formulas import configured_catalog
from app.master_layouts import (
    LAYOUTS,
    formula_keys,
    layout_code,
    merge_cell_fills,
    merge_master_data,
    transferable_formula,
)
from app.master_sequences import positive_sequence
from app.models import (
    AccountingPeriod,
    InvoiceLine,
    MasterPendingWorkbook,
    Provision,
    ReconciliationLog,
    ReferenceCounter,
    Shipment,
    ShipmentIdentifier,
    Supplier,
    User,
)
from app.references import (
    DEPARTMENTS,
    OPERATIONS,
    PROCESSES,
    VERSION,
    generate_reference,
    next_reference_sequence,
    normalize_identifier,
    normalize_reference,
    operation_classification,
    operation_matches,
    parse_reference,
    reserve_manual_sequence,
)
from app.schemas import (
    AuditRead,
    IdentifierCreate,
    IdentifierRead,
    MasterReferenceEntry,
    MasterSheetPage,
    Operation,
    Page,
    PeriodCreate,
    PeriodRead,
    ProvisionCreate,
    ProvisionPatch,
    ProvisionRead,
    ReferenceInput,
    SheetRowAction,
    ShipmentBatchPatch,
    ShipmentCreate,
    ShipmentExcelSource,
    ShipmentPatch,
    ShipmentRead,
    SupplierCreate,
    SupplierPatch,
    SupplierRead,
    UserCreate,
    UserPatch,
    UserRead,
    validate_total,
)
from app.sheet_rows import (
    MAX_POSITION,
    POSITION,
    REMOVED,
    active_sheet,
    lock_sheet,
    persist_positions,
    sheet_order,
    sheet_records,
    sheet_slots,
)
from app.storage_types import QueryText

router = APIRouter(prefix="/api/v1")
DB = Annotated[Session, Depends(get_session)]
Actor = Annotated[User, Depends(current_user)]
Writer = Annotated[User, Depends(operational_user)]
MasterWriter = Annotated[User, Depends(master_writer)]
Admin = Annotated[User, Depends(admin_user)]
Limit = Annotated[int, Query(ge=1, le=100)]
Offset = Annotated[int, Query(ge=0, le=1000000)]
ADMIN_LOCK = 638917240


def lock_administration(session):
    lock_transaction(session.connection(), ADMIN_LOCK)


def owned(statement, user):
    return statement if consolidated(user) else statement.where(Shipment.owner_id == user.id)


def shipment_for(session, user, shipment_id):
    shipment = session.scalar(
        owned(select(Shipment).where(Shipment.id == shipment_id, active_sheet()), user)
    )
    if shipment is None:
        raise HTTPException(404, "Shipment not found")
    return shipment


def version_matches(row, expected):
    if row.row_version != expected:
        raise HTTPException(409, "Record changed; reload and retry with its current version")


def page(session, statement, schema, limit, offset):
    total = session.scalar(select(func.count()).select_from(statement.order_by(None).subquery()))
    rows = session.scalars(statement.limit(limit).offset(offset)).all()
    return {
        "items": [schema.model_validate(row) for row in rows],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


def record_change(
    session,
    request,
    user,
    action,
    obj,
    schema,
    *,
    before=None,
    shipment_id=None,
    provision_id=None,
    commit_now=True,
):
    try:
        session.flush([obj])
        session.flush()
        session.add(
            ReconciliationLog(
                actor_user_id=user.id,
                event_type=action,
                severity="GREEN",
                rule_version="PHASE2_V1",
                shipment_id=shipment_id,
                provision_id=provision_id,
                evidence={"actor_name": user.display_name, "actor_email": user.email},
                before_values=before or {},
                after_values=schema.model_validate(obj).model_dump(mode="json"),
                request_id=UUID(request.state.request_id),
            )
        )
        if commit_now:
            session.commit()
            session.refresh(obj)
    except StaleDataError:
        session.rollback()
        raise HTTPException(409, "Record changed; reload and retry") from None
    except IntegrityError:
        session.rollback()
        raise HTTPException(409, "Duplicate record or conflicting database constraint") from None
    except DataError:
        session.rollback()
        raise HTTPException(422, "Values exceed supported database precision") from None
    return obj


def supplier_valid(session, supplier_id):
    if supplier_id is None:
        return
    supplier = session.get(Supplier, supplier_id)
    if supplier is None or not supplier.is_active:
        raise HTTPException(422, "Supplier does not exist or is inactive")


def open_period(session, month):
    period = session.scalar(
        lock_rows(
            select(AccountingPeriod).where(AccountingPeriod.period_month == month),
            AccountingPeriod,
            read=True,
        )
    )
    if period is None or period.status != "OPEN":
        raise HTTPException(409, "Provision requires an existing open accounting period")
    return period


@router.get("/auth/config", tags=["Authentication"])
def auth_config(request: Request):
    s = request.app.state.settings
    if s.auth_mode == "development":
        return {
            "enabled": False,
            "auth_mode": "development",
            "storage": "sqlite",
            "authority": None,
            "frontend_client_id": None,
            "scope": None,
        }
    enabled = s.entra_configured and s.entra_frontend_client_id in s.entra_allowed_client_ids
    return {
        "enabled": enabled,
        "auth_mode": "entra",
        "authority": s.authority if enabled else None,
        "api_client_id": str(s.entra_api_client_id) if enabled else None,
        "frontend_client_id": str(s.entra_frontend_client_id)
        if s.entra_frontend_client_id
        else None,
        "scope": f"api://{s.entra_api_client_id}/{s.entra_required_scope}" if enabled else None,
    }


@router.get("/auth/me", response_model=UserRead, tags=["Authentication"])
def me(user: Actor):
    return user


@router.get("/references/catalogs", tags=["References"])
def reference_catalogs(request: Request, user: Actor, session: DB):
    can_edit = can_edit_masters(user)
    units_configured = bool(request.app.state.settings.business_units)
    analyst_assigned = getattr(user, "analyst_code", None) is not None
    companies = (
        select(Shipment.company_code, Shipment.operation_code, Shipment.status)
        .where(active_sheet())
        .distinct()
    )
    if user.role == "OPERATOR":
        companies = companies.where(Shipment.owner_id == user.id)
    catalog_rows = session.execute(companies).all()
    return {
        "version": VERSION,
        "process_codes": sorted(PROCESSES),
        "operation_codes": sorted(OPERATIONS),
        "shipment_statuses": sorted({r.status for r in catalog_rows if r.status}),
        "master_layouts": LAYOUTS,
        "department_codes": sorted(DEPARTMENTS),
        "business_units": request.app.state.settings.business_units,
        "business_units_configured": bool(request.app.state.settings.business_units),
        "sequence_digits": 4,
        "company_codes": list(COMPANY_CODES),
        "master_access": {
            "can_edit": can_edit,
            "can_create": can_edit
            and units_configured
            and (analyst_assigned or user.role == "SUPER_ADMIN"),
            "edit_scope": "ALL" if user.role == "SUPER_ADMIN" else "OWN" if can_edit else "NONE",
            "read_only_reason": None
            if can_edit
            else (
                "Tu perfil de Gerencia permite consultar los masters. "
                "La edición corresponde a Operaciones y Administración."
                if user.role == "MANAGER"
                else "Tu perfil de Finanzas permite consultar los masters. "
                "La edición operativa corresponde a Operaciones y Administración."
            ),
        },
    }


@router.post("/references/normalize", tags=["References"])
def reference_normalize(data: ReferenceInput, request: Request, user: Actor):
    try:
        parsed = parse_reference(data.raw_value)
        catalog = request.app.state.settings.business_units
        return {
            **asdict(parsed),
            "normalization_version": VERSION,
            "business_units_configured": bool(catalog),
            "business_unit_registered": parsed.business_unit in catalog if catalog else None,
        }
    except ValueError as error:
        raise HTTPException(422, str(error)) from None


@router.get("/users", response_model=Page[UserRead], tags=["Administration"])
def users(session: DB, user: Admin, limit: Limit = 50, offset: Offset = 0):
    return page(session, select(User).order_by(User.created_at, User.id), UserRead, limit, offset)


@router.post("/users", response_model=UserRead, status_code=201, tags=["Administration"])
def create_user(data: UserCreate, request: Request, session: DB, user: Admin):
    tenant_id = request.app.state.settings.entra_tenant_id
    lock_administration(session)
    row = User(entra_tenant_id=tenant_id, **data.model_dump(exclude={"last_reference_sequence"}))
    session.add(row)
    # Flush inside record_change catches uniqueness failures. Counter references a preassigned UUID.
    from uuid import uuid4

    row.id = uuid4()
    if data.analyst_code is not None:
        session.add(ReferenceCounter(owner_id=row.id, last_value=data.last_reference_sequence))
    return record_change(session, request, user, "USER_CREATED", row, UserRead)


@router.patch("/users/{user_id}", response_model=UserRead, tags=["Administration"])
def patch_user(user_id: UUID, data: UserPatch, request: Request, session: DB, user: Admin):
    lock_administration(session)
    row = session.get(User, user_id)
    if row is None:
        raise HTTPException(404, "User not found")
    version_matches(row, data.expected_version)
    updates = data.model_dump(exclude_unset=True, exclude={"expected_version"})
    losing_admin = updates.get("role", row.role) != "SUPER_ADMIN" or not updates.get(
        "is_active", row.is_active
    )
    if row.role == "SUPER_ADMIN" and row.is_active and losing_admin:
        others = session.scalar(
            select(func.count())
            .select_from(User)
            .where(User.id != row.id, User.role == "SUPER_ADMIN", User.is_active == true())
        )
        if not others:
            raise HTTPException(409, "At least one active Super Admin must remain")
    before = UserRead.model_validate(row).model_dump(mode="json")
    for key, value in updates.items():
        setattr(row, key, str(value) if key == "email" else value)
    return record_change(session, request, user, "USER_UPDATED", row, UserRead, before=before)


@router.get("/suppliers", response_model=Page[SupplierRead], tags=["Catalogs"])
def suppliers(session: DB, user: Actor, limit: Limit = 50, offset: Offset = 0):
    return page(session, select(Supplier).order_by(Supplier.code), SupplierRead, limit, offset)


@router.post("/suppliers", response_model=SupplierRead, status_code=201, tags=["Catalogs"])
def create_supplier(data: SupplierCreate, request: Request, session: DB, user: Admin):
    row = Supplier(**data.model_dump())
    session.add(row)
    return record_change(session, request, user, "SUPPLIER_CREATED", row, SupplierRead)


@router.patch("/suppliers/{supplier_id}", response_model=SupplierRead, tags=["Catalogs"])
def patch_supplier(
    supplier_id: UUID, data: SupplierPatch, request: Request, session: DB, user: Admin
):
    row = session.get(Supplier, supplier_id)
    if row is None:
        raise HTTPException(404, "Supplier not found")
    version_matches(row, data.expected_version)
    before = SupplierRead.model_validate(row).model_dump(mode="json")
    for key, value in data.model_dump(exclude_unset=True, exclude={"expected_version"}).items():
        setattr(row, key, value)
    return record_change(
        session, request, user, "SUPPLIER_UPDATED", row, SupplierRead, before=before
    )


@router.get("/periods", response_model=Page[PeriodRead], tags=["Catalogs"])
def periods(session: DB, user: Actor, limit: Limit = 50, offset: Offset = 0):
    return page(
        session,
        select(AccountingPeriod).order_by(AccountingPeriod.period_month.desc()),
        PeriodRead,
        limit,
        offset,
    )


@router.post("/periods", response_model=PeriodRead, status_code=201, tags=["Catalogs"])
def create_period(data: PeriodCreate, request: Request, session: DB, user: Admin):
    row = AccountingPeriod(period_month=data.period_month, status="OPEN")
    session.add(row)
    return record_change(session, request, user, "PERIOD_CREATED", row, PeriodRead)


def filtered_shipments(
    user: Actor,
    q: Annotated[str | None, Query(max_length=200)] = None,
    operation_code: str | None = None,
    status: str | None = None,
    business_unit: str | None = None,
    company_code: str | None = None,
    owner_id: UUID | None = None,
    ship_date_from: date | None = None,
    ship_date_to: date | None = None,
):
    if ship_date_from and ship_date_to and ship_date_from > ship_date_to:
        raise HTTPException(422, "Start date must not be after end date")
    statement = owned(select(Shipment).where(active_sheet()), user)
    for column, value in (
        (Shipment.status, status),
        (Shipment.business_unit, business_unit),
        (Shipment.company_code, company_code),
        (Shipment.owner_id, owner_id),
    ):
        if value is not None:
            statement = statement.where(column == value)
    if operation_code is not None:
        statement = statement.where(operation_matches(Shipment.operation_code, operation_code))
    if q and q.strip():
        value = q.strip()
        identifiers = select(ShipmentIdentifier.shipment_id).where(
            ShipmentIdentifier.raw_value.icontains(value, autoescape=True)
        )
        statement = statement.where(
            or_(
                Shipment.reference_raw.icontains(value, autoescape=True),
                Shipment.company_code.icontains(value, autoescape=True),
                Shipment.carrier_broker_name.icontains(value, autoescape=True),
                Shipment.shipping_line_name.icontains(value, autoescape=True),
                Shipment.master_data.cast(QueryText).icontains(value, autoescape=True),
                Shipment.sender.icontains(value, autoescape=True),
                Shipment.origin.icontains(value, autoescape=True),
                Shipment.destination.icontains(value, autoescape=True),
                Shipment.comments.icontains(value, autoescape=True),
                Shipment.consignee.icontains(value, autoescape=True),
                Shipment.id.in_(identifiers),
            )
        )
    if ship_date_from:
        statement = statement.where(Shipment.ship_date >= ship_date_from)
    if ship_date_to:
        statement = statement.where(Shipment.ship_date <= ship_date_to)
    return statement


@router.get("/masters/owners", tags=["Masters"])
def master_owners(session: DB, user: Actor, request: Request):
    statement = (
        select(User)
        .where(User.analyst_code.in_(MASTER_ANALYST_CODES.values()), User.is_active == true())
        .order_by(User.analyst_code, User.display_name, User.id)
    )
    if not consolidated(user):
        statement = statement.where(User.id == user.id)
    else:
        statement = statement.where(
            or_(User.analyst_code.is_not(None), User.id.in_(select(Shipment.owner_id)))
        )
    sources = request.app.state.settings.master_excel_sources if can_edit_masters(user) else {}
    owners = []
    for row in session.scalars(statement):
        code = layout_code(row)
        entry = {
            "id": row.id,
            "display_name": row.display_name,
            "analyst_code": row.analyst_code,
            "layout_code": code,
        }
        if source := sources.get(code):
            entry["source_workbook"] = source.name
        owners.append(entry)
    return owners


@router.get("/shipments/summary", tags=["Masters"])
def shipment_summary(session: DB, statement=Depends(filtered_shipments)):
    rows = statement.order_by(None).subquery()
    counts = dict(
        session.execute(select(rows.c.status, func.count()).group_by(rows.c.status)).all()
    )
    return {"total": sum(counts.values()), "by_status": counts}


@router.get("/shipments", response_model=Page[ShipmentRead], tags=["Masters"])
def shipments(
    session: DB,
    limit: Limit = 50,
    offset: Offset = 0,
    statement=Depends(filtered_shipments),
):
    return page(
        session,
        statement.order_by(Shipment.created_at.desc(), Shipment.id),
        ShipmentRead,
        limit,
        offset,
    )


def master_statement(
    user: Actor,
    operation_code: Operation | None = None,
    owner_id: UUID | None = None,
    statement=Depends(filtered_shipments),
):
    # Owner is optional for consolidated roles; operators retain their existing scope.
    if not consolidated(user) and owner_id is not None and owner_id != user.id:
        raise HTTPException(403, "Cannot access another owner's master")
    if owner_id:
        statement = statement.where(Shipment.owner_id == owner_id)
    return (
        statement.where(operation_matches(Shipment.operation_code, operation_code))
        if operation_code
        else statement
    )


SORT_FIELDS = {
    "plant_code": "text",
    **{field["key"]: field["kind"] for layout in LAYOUTS.values() for field in layout["fields"]},
}
MASTER_EXCEL = Shipment.source_metadata["master_import"]


def master_order(column, direction, dialect):
    if column not in SORT_FIELDS:
        raise HTTPException(422, "Selecciona una columna del master para ordenar")
    if column == "master.sec":
        # SEC is an editable display value. Sort by that value, placing blanks
        # last and keeping the immutable internal sequence for record ordering.
        value = func.nullif(func.trim(Shipment.master_data["sec"].as_string()), "")
        numeric = (
            try_cast(value, BigInteger)
            if dialect == "mssql"
            else case((value.regexp_match(r"^[0-9]{1,18}$"), cast(value, BigInteger)))
        )
        return (*master_sort(numeric, direction), *master_sort(func.lower(value), direction))
    elif column.startswith("master."):
        value = func.lower(func.nullif(Shipment.master_data[column[7:]].as_string(), ""))
    elif SORT_FIELDS[column] == "supplier":
        prefix = column.removesuffix("_id")
        supplier_name = (
            select(Supplier.legal_name)
            .where(Supplier.id == getattr(Shipment, column))
            .scalar_subquery()
        )
        value = func.lower(func.coalesce(supplier_name, getattr(Shipment, prefix + "_name")))
    else:
        value = getattr(Shipment, column)
        if SORT_FIELDS[column] != "date":
            value = func.lower(func.nullif(value, ""))
    return master_sort(value, direction)


def master_sort(value, direction="asc"):
    order = value.asc() if direction == "asc" else value.desc()
    return case((value.is_(None), 1), else_=0), order


def master_reference_entries(session, user):
    """Read literal reference cells, including noncanonical imported duplicates.

    Scope follows the existing shipment permissions and is independent of the
    selected master, search, sort, dates and column filters.
    """
    statement = owned(
        select(
            Shipment.id,
            Shipment.owner_id,
            User.display_name.label("master"),
            Shipment.reference_raw,
            Shipment.master_data,
            Shipment.reference_sequence,
            MASTER_EXCEL["excel_values"].label("excel_values"),
            MASTER_EXCEL["filename"].as_string().label("filename"),
            MASTER_EXCEL["sheet"].as_string().label("sheet"),
            MASTER_EXCEL["row"].as_integer().label("row"),
        )
        .join(User, User.id == Shipment.owner_id)
        .where(active_sheet()),
        user,
    )
    entries = []
    for item in session.execute(statement).mappings():
        excel = item["excel_values"] or {}
        raw = excel.get("reference_raw", item["reference_raw"])
        if raw is None or not str(raw).strip():
            continue
        sec = excel.get(
            "master.sec", (item["master_data"] or {}).get("sec", item["reference_sequence"])
        )
        entries.append(
            {
                "id": item["id"],
                "owner_id": item["owner_id"],
                "master": item["master"],
                "reference": str(raw),
                "sec": str(sec) if sec is not None else None,
                "filename": item["filename"],
                "sheet": item["sheet"],
                "row": item["row"],
            }
        )
    return entries


@router.get(
    "/masters/reference-entries", response_model=list[MasterReferenceEntry], tags=["Masters"]
)
def reference_entries(session: DB, user: Actor):
    """Reference audit index for all masters available to the current user."""
    return master_reference_entries(session, user)


@router.get("/masters/shipments", response_model=MasterSheetPage, tags=["Masters"])
def master_shipments(
    request: Request,
    session: DB,
    user: Actor,
    limit: Limit = 50,
    offset: Offset = 0,
    sheet: bool = False,
    owner_id: UUID | None = None,
    sort_by: Annotated[str, Query(max_length=64)] = "",
    sort_direction: Literal["asc", "desc"] = "asc",
    statement=Depends(master_statement),
):
    if sort_by:
        statement = statement.order_by(
            *master_order(sort_by, sort_direction, session.get_bind().dialect.name)
        )
    if sheet:
        # Inline entries follow the imported sheet in their original capture
        # order. Explicit column sorts still take precedence over this tie-break.
        statement = statement.order_by(*sheet_order())
    statement = statement.order_by(
        Shipment.created_at.desc(), *master_sort(Shipment.reference_sequence), Shipment.id
    )
    if sheet:
        if owner_id is None:
            raise HTTPException(422, "Selecciona un responsable para cargar la hoja completa")
        # One ordered result keeps the counts and spreadsheet indexes consistent.
        rows = session.scalars(statement).all()
        pending = session.scalar(
            select(func.coalesce(func.sum(MasterPendingWorkbook.row_count), 0)).where(
                MasterPendingWorkbook.owner_id == owner_id
            )
        )
        source = MasterPendingWorkbook.snapshot
        sheets = session.execute(
            select(
                MasterPendingWorkbook.source_key,
                source["filename"].as_string().label("filename"),
                source["sheet"].as_string().label("sheet"),
            )
            .where(
                MasterPendingWorkbook.owner_id == owner_id,
                source["excel_rows"].as_integer().is_not(None),
            )
            .order_by(MasterPendingWorkbook.updated_at.desc(), MasterPendingWorkbook.source_key)
        ).mappings()
        catalog = {}
        if can_edit_masters(user):
            owner = session.get(User, owner_id)
            code = layout_code(owner)
            catalog = session.scalar(
                select(source["formula_catalog"])
                .where(
                    MasterPendingWorkbook.owner_id == owner_id,
                    source["excel_rows"].as_integer().is_not(None),
                )
                .order_by(MasterPendingWorkbook.updated_at.desc(), MasterPendingWorkbook.source_key)
                .limit(1)
            )
            if not isinstance(catalog, dict):
                catalog = configured_catalog(
                    request.app.state.settings.master_excel_sources.get(code), code
                )
        # Use the whole selected master, even when searching or filtering.
        # Capture templates continue beyond existing SEC without creating records.
        captured = session.execute(
            owned(
                select(Shipment.master_data["sec"].as_string(), Shipment.reference_sequence), user
            ).where(Shipment.owner_id == owner_id)
        ).all()
        counter = session.scalar(
            select(ReferenceCounter.last_value).where(ReferenceCounter.owner_id == owner_id)
        )
        highest_sec = max(
            counter or 0,
            len(captured),
            max(
                (
                    positive_sequence(sec) or positive_sequence(sequence)
                    for sec, sequence in captured
                ),
                default=0,
            ),
        )
        return {
            "items": rows,
            "total": len(rows),
            "highest_sec": highest_sec,
            "limit": len(rows),
            "offset": 0,
            "pending_review": pending,
            "excel_sheets": list(sheets),
            "formula_catalog": catalog,
        }
    return page(session, statement, ShipmentRead, limit, offset)


@router.post("/masters/{owner_id}/row-actions", response_model=list[ShipmentRead], tags=["Masters"])
def master_row_action(
    owner_id: UUID, data: SheetRowAction, request: Request, session: DB, user: MasterWriter
):
    if user.role != "SUPER_ADMIN" and owner_id != user.id:
        raise HTTPException(403, "No puedes modificar otro master")
    owner = session.get(User, owner_id)
    if owner is None or layout_code(owner) not in LAYOUTS:
        raise HTTPException(422, "Selecciona un master válido")
    destination = None
    if data.action == "transfer":
        if user.role != "SUPER_ADMIN":
            raise HTTPException(403, "Solo Administración puede mover operaciones entre masters")
        destination = session.get(User, data.target_owner_id) if data.target_owner_id else None
        if (
            not destination
            or destination.id == owner_id
            or not destination.is_active
            or layout_code(destination) not in LAYOUTS
        ):
            raise HTTPException(422, "Selecciona otro master activo")
    for uid in sorted({owner_id, *([destination.id] if destination else [])}):
        lock_sheet(session, uid)
    slots = sheet_slots(sheet_records(session, owner_id, lock=True))
    if data.selected_ids is not None:
        if data.action != "delete" or len(set(data.selected_ids)) != len(data.selected_ids):
            raise HTTPException(422, "Selecciona filas distintas para eliminar")
        ids = set(data.selected_ids)
        selected = [row for row in slots if row and row.id in ids]
        if len(selected) != len(ids):
            raise HTTPException(
                409, "Alguna fila cambió de master o ya fue eliminada. Actualiza la hoja."
            )
    else:
        if [row.id if row else None for row in slots] != data.snapshot:
            raise HTTPException(
                409, "La estructura del master cambió. Actualízalo y vuelve a intentar."
            )
        if data.row > len(slots):
            if data.action == "insert":
                return [row for row in slots if row]
            raise HTTPException(422, "Selecciona una fila existente")
        selected = slots[data.row : data.row + data.count]
    actual = [row for row in selected if row]
    for row in actual:
        version_matches(row, data.versions.get(row.id))
    before = {row.id: ShipmentRead.model_validate(row).model_dump(mode="json") for row in actual}
    action = data.action
    if action == "insert":
        slots[data.row : data.row] = [None] * data.count
    elif action == "move":
        if not actual or data.target is None:
            raise HTTPException(422, "Selecciona un rango de filas guardadas y un destino")
        if data.row <= data.target <= data.row + len(selected):
            return [r for r in slots if r]
        target = min(data.target, len(slots))
        del slots[data.row : data.row + len(selected)]
        if target > data.row:
            target -= len(selected)
        slots[target:target] = selected
    elif action in {"delete", "transfer"}:
        for row in actual:
            linked = (
                row.parent_shipment_id is not None
                or session.scalar(
                    select(Shipment.id).where(Shipment.parent_shipment_id == row.id).limit(1)
                )
                or session.scalar(
                    select(Provision.id).where(Provision.shipment_id == row.id).limit(1)
                )
                or session.scalar(
                    select(InvoiceLine.id).where(InvoiceLine.shipment_id == row.id).limit(1)
                )
            )
            if linked:
                raise HTTPException(
                    409,
                    "La fila tiene facturas, provisiones o referencias vinculadas. No puedes eliminarla ni cambiar su master.",
                )
        if destination:
            target_slots = sheet_slots(sheet_records(session, destination.id, lock=True))
            allowed = {f["key"] for f in LAYOUTS[layout_code(destination)]["fields"]}
            allowed.update("master." + k for k in formula_keys(layout_code(destination)))
            source_fields = {f["key"] for f in LAYOUTS[layout_code(owner)]["fields"]}
            for row in actual:
                data_values = {
                    key: value
                    for key, value in (row.master_data or {}).items()
                    if transferable_formula(
                        key, value, layout_code(owner), layout_code(destination)
                    )
                }
                excel = (row.source_metadata or {}).get("master_import", {}).get("excel_values", {})
                if (
                    any(
                        value and "master." + key not in allowed
                        for key, value in data_values.items()
                    )
                    or any(value and key not in allowed for key, value in excel.items())
                    or any(
                        getattr(row, key, None)
                        for key in source_fields - allowed
                        if not key.startswith("master.")
                    )
                ):
                    raise HTTPException(
                        422,
                        "El master de destino no tiene todas las columnas con datos. No se movió ninguna fila.",
                    )
                sequence = next_reference_sequence(session, destination)
                row.owner_id = destination.id
                row.reference_sequence = sequence
                row.master_data = {
                    **data_values,
                    "sec": str(sequence),
                    "owner": LAYOUTS[layout_code(destination)].get("owner_name")
                    or destination.display_name,
                }
                metadata = dict(row.source_metadata or {})
                imported = dict(metadata.get("master_import", {}))
                if imported:
                    imported["excel_values"] = {
                        k: v for k, v in excel.items() if k not in {"master.sec", "master.owner"}
                    }
                    imported["edited_fields"] = sorted(
                        set(imported.get("edited_fields", [])) | {"master.sec", "master.owner"}
                    )
                    metadata["master_import"] = imported
                    row.source_metadata = metadata
                target_slots.append(row)
                session.flush()
            persist_positions(target_slots)
        else:
            for row in actual:
                row.status = "CANCELLED"
                row.source_metadata = {**(row.source_metadata or {}), REMOVED: True}
        if data.selected_ids is not None:
            slots = [row for row in slots if row is None or row.id not in ids]
        else:
            del slots[data.row : data.row + len(selected)]
    elif action == "restore":
        if not actual:
            raise HTTPException(422, "Selecciona una fila guardada")
        for row in actual:
            values = dict(row.master_data or {})
            excel = dict((row.source_metadata or {}).get("master_import", {}))
            raw = dict(excel.get("excel_values", {}))
            if not (raw.get("master.sec", values.get("sec"))):
                sec = 0
                for log in session.scalars(
                    select(ReconciliationLog)
                    .where(ReconciliationLog.shipment_id == row.id)
                    .order_by(ReconciliationLog.occurred_at.desc(), ReconciliationLog.id.desc())
                ):
                    previous = log.before_values or {}
                    sec = positive_sequence(
                        (previous.get("excel_cells") or {}).get("master.sec")
                    ) or positive_sequence((previous.get("master_data") or {}).get("sec"))
                    if sec:
                        break
                sec = (
                    sec
                    or positive_sequence(row.legacy_sec)
                    or positive_sequence(row.reference_sequence)
                )
                # Never assign a number that another operation already uses.
                used = (
                    session.scalar(
                        select(Shipment.id)
                        .where(
                            Shipment.owner_id == owner_id,
                            Shipment.id != row.id,
                            Shipment.master_data["sec"].as_string() == str(sec),
                        )
                        .limit(1)
                    )
                    if sec
                    else None
                )
                values["sec"] = str(
                    sec if sec and not used else next_reference_sequence(session, owner)
                )
                raw.pop("master.sec", None)
            if not raw.get("master.owner", values.get("owner", owner.display_name)):
                values["owner"] = (
                    LAYOUTS[layout_code(owner)].get("owner_name") or owner.display_name
                )
                raw.pop("master.owner", None)
            row.master_data = values
            if excel:
                row.source_metadata = {
                    **row.source_metadata,
                    "master_import": {**excel, "excel_values": raw},
                }
    if len(slots) > MAX_POSITION:
        raise HTTPException(422, "La hoja excede el límite de filas")
    if action != "restore":
        persist_positions(slots)
    try:
        session.flush()
        for row in actual:
            session.add(
                ReconciliationLog(
                    actor_user_id=user.id,
                    event_type="SHEET_ROW_" + action.upper(),
                    severity="GREEN",
                    rule_version="SHEET_ROWS_V1",
                    shipment_id=row.id,
                    evidence={
                        "actor_name": user.display_name,
                        "actor_email": user.email,
                        "source_owner_id": str(owner_id),
                        "target_owner_id": str(destination.id) if destination else None,
                    },
                    before_values=before[row.id],
                    after_values=ShipmentRead.model_validate(row).model_dump(mode="json"),
                    request_id=UUID(request.state.request_id),
                )
            )
        session.commit()
    except (IntegrityError, StaleDataError):
        session.rollback()
        raise HTTPException(409, "La hoja cambió mientras guardabas. Actualízala.") from None
    return [row for row in slots if row]


@router.get("/masters/summary", tags=["Masters"])
def master_summary(session: DB, statement=Depends(master_statement)):
    return shipment_summary(session, statement)


@router.get("/shipments/{shipment_id}", response_model=ShipmentRead, tags=["Masters"])
def shipment_detail(shipment_id: UUID, session: DB, user: Actor):
    return shipment_for(session, user, shipment_id)


@router.get(
    "/shipments/{shipment_id}/excel-source",
    response_model=ShipmentExcelSource | None,
    tags=["Masters"],
)
def shipment_excel_source(shipment_id: UUID, session: DB, user: Actor):
    shipment = shipment_for(session, user, shipment_id)
    source = (shipment.source_metadata or {}).get("master_import", {})
    values = source.get("original_cells")
    if values is None:
        return None
    headers = source.get("original_headers")
    if headers is None:
        owner = session.get(User, shipment.owner_id)
        layout = LAYOUTS.get(layout_code(owner), {})
        headers = {field["source_column"]: field["label"] for field in layout.get("fields", [])}
    formulas = set(source.get("formula_columns", []))
    return {
        "filename": source["filename"],
        "sheet": source["sheet"],
        "row": source["row"],
        "cells": [
            {
                "column": column,
                "header": headers.get(column),
                "value": str(value) if (value := values.get(column)) is not None else None,
                "formula": column in formulas,
            }
            for column in sorted(
                headers.keys() | values.keys() | formulas, key=lambda c: (len(c), c)
            )
        ],
    }


def shipment_supplier_values(session, values):
    """Keep a catalog link or a manual name, never a stale link behind new text."""
    for prefix in ("carrier_broker", "shipping_line"):
        id_key, name_key = prefix + "_id", prefix + "_name"
        if name_key in values:
            values[name_key] = (values[name_key] or "").strip() or None
            if values[name_key]:
                values[id_key] = None
        if id_key in values:
            supplier_valid(session, values[id_key])
            if name_key not in values or values[id_key]:
                values[name_key] = None
    return values


@router.post("/shipments", response_model=ShipmentRead, status_code=201, tags=["Masters"])
def create_shipment(
    data: ShipmentCreate,
    request: Request,
    session: DB,
    user: MasterWriter,
    append_to_sheet: bool = False,
    sheet_position: Annotated[int | None, Query(ge=1, le=MAX_POSITION)] = None,
):
    owner = user
    if data.owner_id is not None and data.owner_id != user.id:
        if user.role != "SUPER_ADMIN":
            raise HTTPException(403, "Solo Administración puede crear en otro master")
        owner = session.get(User, data.owner_id)
        if owner is None or not owner.is_active or owner.analyst_code not in range(1, 9):
            raise HTTPException(422, "Selecciona un responsable activo del master")
    lock_sheet(session, owner.id)
    if sheet_position is not None:
        if not append_to_sheet:
            raise HTTPException(422, "Selecciona una fila de captura")
        slots = sheet_slots(sheet_records(session, owner.id, lock=True))
        if sheet_position <= len(slots) and slots[sheet_position - 1] is not None:
            raise HTTPException(409, "La fila fue ocupada. Actualiza el master antes de guardar.")
        persist_positions(slots)
    catalog = request.app.state.settings.business_units
    if data.business_unit is not None and not catalog:
        raise HTTPException(503, "An approved business unit catalog must be configured")
    if data.business_unit is not None and data.business_unit not in catalog:
        raise HTTPException(422, "Business unit is not in the approved catalog")
    values = shipment_supplier_values(
        session, data.model_dump(exclude={"owner_id", "reference_raw", "parent_shipment_id"})
    )
    try:
        values["master_data"] = merge_master_data(owner, {}, values["master_data"])
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    reference = None
    parent = None
    movement_number = None
    if data.parent_shipment_id:
        from app.reference_families import prepare_movement

        parent, reference, movement_number = prepare_movement(session, user, data)
    sequence = None
    if data.reference_raw is not None and not data.reference_raw.strip():
        raise HTTPException(422, "Captura una referencia o deja el campo vacío para generarla")
    try:
        if parent is not None:
            sequence = next_reference_sequence(session, owner)
        elif data.reference_raw is None:
            if not data.operation_code or not data.business_unit:
                raise HTTPException(
                    422, "Para generar automáticamente la referencia, captura TYPE y BU."
                )
            reference, sequence = generate_reference(
                session,
                owner,
                process=data.process_code,
                operation=data.operation_code,
                year=data.reference_year,
                business_unit=data.business_unit,
                department=data.department_code,
                business_units=catalog,
            )
        else:
            sequence = next_reference_sequence(session, owner)
    except ValueError as error:
        raise HTTPException(409, str(error)) from None
    mode, service, direction = operation_classification(data.operation_code)
    values["master_data"].setdefault("sec", str(sequence))
    if append_to_sheet:
        values["source_metadata"] = {"sheet_append": True}
        if sheet_position is not None:
            values["source_metadata"][POSITION] = sheet_position
    row = Shipment(
        **values,
        owner_id=owner.id,
        parent_shipment_id=parent.id if parent else None,
        movement_number=movement_number,
        reference_raw=reference,
        reference_normalized=normalize_reference(reference) if reference else None,
        normalization_version=VERSION if reference else None,
        reference_sequence=sequence,
        transport_mode=mode,
        service_category=service,
        direction=direction,
    )
    from uuid import uuid4

    row.id = uuid4()
    session.add(row)
    if data.reference_raw is not None and parent is None:
        with session.no_autoflush:
            edit_reference(session, row, data.reference_raw.strip())
    elif reference:
        session.add(
            ShipmentIdentifier(
                shipment_id=row.id,
                kind="REFERENCE",
                raw_value=reference,
                normalized_value=normalize_reference(reference),
                normalization_version=VERSION,
            )
        )
    return record_change(
        session, request, user, "SHIPMENT_CREATED", row, ShipmentRead, shipment_id=row.id
    )


def remember_reference(session, row, raw, normalized, version):
    if any(
        isinstance(item, ShipmentIdentifier)
        and item.shipment_id == row.id
        and item.kind == "REFERENCE"
        and item.normalized_value == normalized
        for item in session.new
    ):
        return
    existing = session.scalar(
        select(ShipmentIdentifier.id).where(
            ShipmentIdentifier.shipment_id == row.id,
            ShipmentIdentifier.kind == "REFERENCE",
            ShipmentIdentifier.normalized_value == normalized,
        )
    )
    if existing is None:
        session.add(
            ShipmentIdentifier(
                shipment_id=row.id,
                kind="REFERENCE",
                raw_value=raw,
                normalized_value=normalized,
                normalization_version=version,
            )
        )


def add_reference_alias(session, row, suffix):
    if row.reference_normalized is None:
        raise HTTPException(
            409, "Shipment requires a normalized base reference before adding aliases"
        )
    value = f"{row.reference_normalized}.{suffix}"
    remember_reference(session, row, value, value, row.normalization_version or VERSION)


def edit_reference(session, row, raw):
    normalized = normalize_reference(raw) if raw else None
    if normalized and len(normalized) > 160:
        raise HTTPException(422, "La referencia normalizada admite hasta 160 caracteres")
    if normalized:
        aliases = select(ShipmentIdentifier.shipment_id).where(
            ShipmentIdentifier.kind == "REFERENCE",
            ShipmentIdentifier.normalized_value == normalized,
        )
        if session.scalar(
            select(Shipment.id).where(
                Shipment.id != row.id,
                or_(Shipment.reference_normalized == normalized, Shipment.id.in_(aliases)),
            )
        ):
            raise HTTPException(422, "La referencia ya pertenece a otro embarque")
    if row.reference_raw and row.reference_normalized:
        remember_reference(
            session,
            row,
            row.reference_raw,
            row.reference_normalized,
            row.normalization_version or VERSION,
        )
    row.reference_raw = raw
    row.reference_normalized = normalized
    row.normalization_version = VERSION if normalized else None
    if normalized:
        remember_reference(session, row, raw, normalized, VERSION)
        reserve_manual_sequence(session, session.get(User, row.owner_id), raw)


@router.patch("/shipments/{shipment_id}", response_model=ShipmentRead, tags=["Masters"])
def patch_shipment(
    shipment_id: UUID, data: ShipmentPatch, request: Request, session: DB, user: MasterWriter
):
    return apply_shipment_patch(shipment_id, data, request, session, user)


@router.post("/masters/shipments/batch-patch", response_model=list[ShipmentRead], tags=["Masters"])
def patch_shipments_batch(
    data: ShipmentBatchPatch, request: Request, session: DB, user: MasterWriter
):
    if len({item.id for item in data.items}) != len(data.items):
        raise HTTPException(422, "El lote tiene filas repetidas")
    records = []
    try:
        for item in sorted(data.items, key=lambda item: item.id):
            records.append(
                apply_shipment_patch(item.id, item.patch, request, session, user, commit_now=False)
            )
        session.commit()
    except (StaleDataError, IntegrityError):
        session.rollback()
        raise HTTPException(409, "El rango cambió. No se guardó ninguna celda.") from None
    return records


def apply_shipment_patch(shipment_id, data, request, session, user, *, commit_now=True):
    row = shipment_for(session, user, shipment_id)
    row = session.scalar(
        lock_rows(
            owned(select(Shipment).where(Shipment.id == row.id, active_sheet()), user), Shipment
        ).execution_options(populate_existing=True)
    )
    if row is None:
        raise HTTPException(409, "La fila ya no está disponible")
    version_matches(row, data.expected_version)
    updates = data.model_dump(exclude_unset=True, exclude={"expected_version"})
    formats = {k: updates.pop(k) for k in ("cell_fills", "cell_font_colors") if k in updates}
    edited_fields = {*updates, *(f"master.{key}" for key in updates.get("master_data") or {})}
    for prefix in ("carrier_broker", "shipping_line"):
        if prefix + "_name" in edited_fields:
            edited_fields.add(prefix + "_id")
    metadata = dict(row.source_metadata or {})
    excel = metadata.get("master_import", {})
    if edited_excel := edited_fields & excel.get("excel_values", {}).keys():
        metadata["master_import"] = {
            **excel,
            "edited_fields": sorted(set(excel.get("edited_fields", ())) | edited_excel),
            "excel_values": {
                key: value
                for key, value in excel["excel_values"].items()
                if key not in edited_excel
            },
        }
        updates["source_metadata"] = metadata
    if "master_data" in updates or formats:
        owner = session.get(User, row.owner_id)
        try:
            if "master_data" in updates:
                updates["master_data"] = merge_master_data(
                    owner, row.master_data, updates["master_data"]
                )
            for field, changes in formats.items():
                colors = merge_cell_fills(owner, metadata.get(field, {}), changes)
                if colors:
                    metadata[field] = colors
                else:
                    metadata.pop(field, None)
                updates["source_metadata"] = metadata
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
    if (
        updates.get("business_unit") is not None
        and updates["business_unit"] != row.business_unit
        and updates["business_unit"] not in request.app.state.settings.business_units
    ):
        raise HTTPException(422, "Selecciona una BU del catálogo de nomenclatura")
    if updates.get("company_code") and updates["company_code"] != row.company_code:
        # Unassigned companies may be cleared and restored. Never mix two assigned
        # companies within an explicitly linked reference family.
        root_id = row.parent_shipment_id or row.id
        conflicting = session.scalar(
            select(Shipment.id)
            .where(
                Shipment.id != row.id,
                or_(Shipment.id == root_id, Shipment.parent_shipment_id == root_id),
                Shipment.company_code != "",
                Shipment.company_code != updates["company_code"],
            )
            .limit(1)
        )
        if conflicting:
            raise HTTPException(422, "La empresa debe coincidir en toda la familia de referencias")
    shipment_supplier_values(session, updates)
    expedited = updates.get("expedited_status", row.expedited_status)
    approval = updates.get("pfa_approval_code", row.pfa_approval_code)
    if (expedited == "APPROVED") != bool(approval):
        raise HTTPException(
            422,
            "Approved expedited status requires a PFA approval code; other statuses must clear it",
        )
    before = ShipmentRead.model_validate(row).model_dump(mode="json")
    # Avoid autoflush: all writes, constraints and audit commit are handled atomically below.
    with session.no_autoflush:
        if "reference_raw" in updates and updates["reference_raw"] != row.reference_raw:
            edit_reference(session, row, updates.pop("reference_raw"))
        for key, value in updates.items():
            setattr(row, key, value)
        if "operation_code" in updates:
            row.transport_mode, row.service_category, row.direction = operation_classification(
                row.operation_code
            )
        if row.damaged_material and row.reference_normalized:
            add_reference_alias(session, row, "DMR")
        if expedited == "PENDING" and row.reference_normalized:
            add_reference_alias(session, row, "PFA")
        elif expedited == "APPROVED" and row.reference_normalized:
            add_reference_alias(session, row, approval)
    return record_change(
        session,
        request,
        user,
        "SHIPMENT_UPDATED",
        row,
        ShipmentRead,
        before=before,
        shipment_id=row.id,
        commit_now=commit_now,
    )


@router.get("/shipments/{shipment_id}/cell-history", tags=["Masters"])
def shipment_cell_history(
    shipment_id: UUID,
    field: Annotated[str, Query(min_length=1, max_length=90)],
    session: DB,
    user: Actor,
    limit: Limit = 25,
    offset: Offset = 0,
):
    shipment = shipment_for(session, user, shipment_id)
    owner = session.get(User, shipment.owner_id)
    layout = LAYOUTS.get(layout_code(owner), {})
    column = next((item for item in layout.get("fields", []) if item["key"] == field), None)
    if not column:
        raise HTTPException(422, "La columna no pertenece a este master.")
    owner_name = (
        layout.get("owner_name") if layout.get("code") == owner.display_name.upper() else None
    ) or owner.display_name
    return cell_history(session, shipment_id, column, owner_name, offset, limit)


@router.get(
    "/shipments/{shipment_id}/identifiers", response_model=list[IdentifierRead], tags=["Masters"]
)
def identifiers(shipment_id: UUID, session: DB, user: Actor):
    shipment_for(session, user, shipment_id)
    return session.scalars(
        select(ShipmentIdentifier)
        .where(ShipmentIdentifier.shipment_id == shipment_id)
        .order_by(ShipmentIdentifier.kind, ShipmentIdentifier.normalized_value)
    ).all()


@router.post(
    "/shipments/{shipment_id}/identifiers",
    response_model=IdentifierRead,
    status_code=201,
    tags=["Masters"],
)
def add_identifier(
    shipment_id: UUID, data: IdentifierCreate, request: Request, session: DB, user: MasterWriter
):
    shipment_for(session, user, shipment_id)
    try:
        normalized = normalize_identifier(data.raw_value)
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    row = ShipmentIdentifier(
        shipment_id=shipment_id,
        kind=data.kind,
        raw_value=data.raw_value,
        normalized_value=normalized,
        normalization_version="IDENTIFIER_V1",
    )
    session.add(row)
    return record_change(
        session, request, user, "IDENTIFIER_ADDED", row, IdentifierRead, shipment_id=shipment_id
    )


@router.get("/provisions", response_model=Page[ProvisionRead], tags=["Provisions"])
def provisions(
    session: DB, user: Actor, limit: Limit = 50, offset: Offset = 0, shipment_id: UUID | None = None
):
    statement = owned(select(Provision).join(Shipment, Shipment.id == Provision.shipment_id), user)
    if shipment_id:
        statement = statement.where(Provision.shipment_id == shipment_id)
    return page(
        session,
        statement.order_by(Provision.created_at.desc(), Provision.id),
        ProvisionRead,
        limit,
        offset,
    )


def provision_for(session, user, provision_id):
    row = session.scalar(
        owned(
            select(Provision)
            .join(Shipment, Shipment.id == Provision.shipment_id)
            .where(Provision.id == provision_id),
            user,
        )
    )
    if row is None:
        raise HTTPException(404, "Provision not found")
    return row


@router.get("/provisions/{provision_id}", response_model=ProvisionRead, tags=["Provisions"])
def provision_detail(provision_id: UUID, session: DB, user: Actor):
    return provision_for(session, user, provision_id)


@router.post("/provisions", response_model=ProvisionRead, status_code=201, tags=["Provisions"])
def create_provision(data: ProvisionCreate, request: Request, session: DB, user: Writer):
    shipment = shipment_for(session, user, data.shipment_id)
    shipment = session.scalar(
        lock_rows(
            owned(select(Shipment).where(Shipment.id == shipment.id, active_sheet()), user),
            Shipment,
        ).execution_options(populate_existing=True)
    )
    if shipment is None or shipment.status == "CANCELLED":
        raise HTTPException(409, "Cannot add provisions to a cancelled shipment")
    supplier_valid(session, data.supplier_id)
    open_period(session, data.month_accrued)
    row = Provision(**data.model_dump(), status="DRAFT")
    from uuid import uuid4

    row.id = uuid4()
    session.add(row)
    return record_change(
        session,
        request,
        user,
        "PROVISION_DRAFT_CREATED",
        row,
        ProvisionRead,
        shipment_id=row.shipment_id,
        provision_id=row.id,
    )


@router.patch("/provisions/{provision_id}", response_model=ProvisionRead, tags=["Provisions"])
def patch_provision(
    provision_id: UUID, data: ProvisionPatch, request: Request, session: DB, user: Writer
):
    row = provision_for(session, user, provision_id)
    version_matches(row, data.expected_version)
    if row.status != "DRAFT":
        raise HTTPException(409, "Only draft provisions can be edited in Phase 2")
    open_period(session, row.month_accrued)
    updates = data.model_dump(exclude_unset=True, exclude={"expected_version"})
    try:
        validate_total(
            updates.get("amount", row.amount), updates.get("extra_charges", row.extra_charges)
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    before = ProvisionRead.model_validate(row).model_dump(mode="json")
    for key, value in updates.items():
        setattr(row, key, value)
    return record_change(
        session,
        request,
        user,
        "PROVISION_DRAFT_UPDATED",
        row,
        ProvisionRead,
        before=before,
        shipment_id=row.shipment_id,
        provision_id=row.id,
    )


@router.get("/audit", response_model=Page[AuditRead], tags=["Audit"])
def audit(session: DB, user: Actor, limit: Limit = 50, offset: Offset = 0):
    statement = select(ReconciliationLog)
    if user.role != "SUPER_ADMIN":
        statement = owned(
            statement.join(Shipment, Shipment.id == ReconciliationLog.shipment_id), user
        )
    return page(
        session,
        statement.order_by(ReconciliationLog.occurred_at.desc(), ReconciliationLog.id),
        AuditRead,
        limit,
        offset,
    )
