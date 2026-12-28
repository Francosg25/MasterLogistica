"""Reusable simulation prices. Bids are stored separately and never price a charge."""

from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import Field, model_validator
from sqlalchemy import select

from app.api import DB
from app.finance import FinanceWriter, commit
from app.models import SimulationCatalog
from app.schemas import Schema

router = APIRouter(prefix="/provisions/tariffs")
MAX_UPLOAD = 64 * 1024 * 1024
MAX_ROWS = 5000
Month = Annotated[str, Field(pattern=r"^(?:19\d\d|[2-9]\d{3})-(?:0[1-9]|1[0-2])$")]
Name = Annotated[str, Field(min_length=1, max_length=250, pattern=r"^[^\x00-\x1f]+$")]


class Service(Schema):
    supplier: Name
    operation: Annotated[Name, Field(max_length=100)]
    origin: Name
    destination: Name
    price: Annotated[str, Field(pattern=r"^[0-9]{1,14}(?:\.[0-9]{1,4})?$")]
    unit: Literal["SERVICIO", "KG"]

    @model_validator(mode="after")
    def positive(self):
        if Decimal(self.price) <= 0:
            raise ValueError("El precio debe ser positivo")
        return self


class Offer(Service):
    # No company or assumed term. A bid may be one of several rounds.
    currency: Literal["USD", "MXN", ""]
    detail: Name
    validity: Annotated[str, Field(max_length=100)] = ""
    source: Annotated[str, Field(min_length=1, max_length=350)]


class Rate(Service):
    company: Literal["MXG", "MXT"]
    concept: Literal["FREIGHT", "BROKER", "STORAGE"]
    start: Month
    end: Month
    currency: Literal["USD", "MXN"]
    source: Annotated[str, Field(max_length=350)] = ""

    @model_validator(mode="after")
    def dates(self):
        if self.start > self.end:
            raise ValueError("Verifica la vigencia")
        return self

    @property
    def key(self):
        return tuple(
            " ".join(s.upper().split())
            for s in (
                self.company,
                self.supplier,
                self.concept,
                self.operation,
                self.origin,
                self.destination,
            )
        )


class Change(Schema):
    revision: int = Field(ge=0)
    rates: list[Rate] = Field(default_factory=list, max_length=MAX_ROWS)
    offers: list[Offer] = Field(default_factory=list, max_length=MAX_ROWS)
    remove: list[Rate] = Field(default_factory=list, max_length=MAX_ROWS)
    replace: bool = False


def catalog(session):
    latest = session.scalar(
        select(SimulationCatalog).order_by(SimulationCatalog.revision.desc()).limit(1)
    )
    if latest is None:
        return dict(revision=0, rates=[], offers=[])
    return dict(revision=latest.revision, **latest.data)


def adjacent(m, delta):
    return (date.fromisoformat(m + "-01") + timedelta(days=delta)).isoformat()[:7]


def merge_rates(current, change):
    # Preserve both sides of a replaced interval, including across year boundaries.
    groups = defaultdict(list)
    additions = defaultdict(list)
    for rate in current:
        groups[rate.key].append(rate)
    for rate in change.remove:
        if rate not in groups[rate.key]:
            raise HTTPException(409, "La tarifa ya cambió. Vuelve a simular el mes.")
        groups[rate.key].remove(rate)
    for rate in change.rates:
        additions[rate.key].append(rate)
    for key, rows in additions.items():
        previous = None
        for new in sorted(rows, key=lambda x: (x.start, x.end)):
            if previous and previous.end >= new.start:
                raise HTTPException(422, "Hay tarifas con vigencias cruzadas en la selección.")
            previous = new
            merged = []
            for old in groups[key]:
                if new.end < old.start or old.end < new.start:
                    merged.append(old)
                    continue
                if old == new:
                    continue
                if not change.replace:
                    raise HTTPException(
                        409,
                        "Ya existe una tarifa en ese periodo. Revisa la vigencia antes de sustituirla.",
                    )
                if old.start < new.start:
                    merged.append(old.model_copy(update={"end": adjacent(new.start, -1)}))
                if old.end > new.end:
                    merged.append(old.model_copy(update={"start": adjacent(new.end, 32)}))
            groups[key] = merged + [new]
    return [
        r.model_dump() for k in sorted(groups) for r in sorted(groups[k], key=lambda x: x.start)
    ]


@router.post("")
def save_catalog(change: Change, session: DB, user: FinanceWriter, response: Response):
    response.headers["Cache-Control"] = "no-store"
    before = catalog(session)
    if change.revision != before["revision"]:
        raise HTTPException(409, "Otra persona actualizó el catálogo. Vuelve a simular el mes.")
    rates = merge_rates([Rate(**r) for r in before["rates"]], change)
    offers = {tuple(sorted(q.items())): q for q in before["offers"]}
    for q in change.offers:
        entry = q.model_dump()
        offers[tuple(sorted(entry.items()))] = entry
    if max(len(rates), len(offers)) > MAX_ROWS:
        raise HTTPException(422, "El catálogo admite hasta 5,000 tarifas y 5,000 ofertas.")
    snapshot = dict(rates=rates, offers=list(offers.values()))
    if snapshot == dict(rates=before["rates"], offers=before["offers"]):
        return before
    version = change.revision + 1
    session.add(SimulationCatalog(revision=version, saved_by=user.id, data=snapshot))
    commit(session)
    return dict(revision=version, **snapshot)


@router.post("/preview")
async def preview_tariffs(request: Request, session: DB, user: FinanceWriter, response: Response):
    from app.tariff_excel import read_rates

    response.headers["Cache-Control"] = "no-store"
    # Release the pilot's SQLite write lock before accepting or reading the workbook.
    await run_in_threadpool(session.rollback)
    data = bytearray()
    async for part in request.stream():
        if len(data) + len(part) > MAX_UPLOAD:
            raise HTTPException(413, "El archivo supera 64 MB")
        data.extend(part)
    try:
        return await run_in_threadpool(read_rates, data)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
