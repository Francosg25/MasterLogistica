"""Manual cancellation is an audited accounting adjustment, not record deletion."""

from datetime import UTC, date, datetime
from decimal import Decimal

from app.models import AccountingPeriod
from tests.test_finance import api, balances, invoice, provision
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

D = Decimal


def cancel(env, row, month="2026-10-01", role="finance", expected=200, **values):
    return api(
        env,
        "post",
        f"/provisions/{row['id']}/cancel",
        {
            "expected_version": row["row_version"],
            "period_month": month,
            "reason": "Registro duplicado de prueba",
            **values,
        },
        role=role,
        expected=expected,
    )


def test_cancellation_once_at_cutoff_and_no_future_matching(local_financial_environment):
    e = local_financial_environment
    shipment = create_shipment(e)
    row = provision(e, shipment, "500")
    assert balances(e)["items"][0]["can_cancel"]
    cancel(e, row, month="2026-11-01")
    assert D(balances(e)["items"][0]["closing_amount"]) == 500
    assert balances(e, "2026-11-01")["total"] == 0
    assert balances(e, "2026-12-01")["total"] == 0
    path = "/balances/query?month=2026-11-01"
    assert api(e, "post", path, {"values_for": "reference"})["values"] == []
    assert api(e, "post", path, {"filters": {}})["total"] == 0
    november = api(e, "get", "/balances?month=2026-11-01&status=CANCELLED")["items"][0]
    assert november["status"] == "CANCELLED" and not november["can_cancel"]
    assert november["cancellation_reason"] == "Registro duplicado de prueba"
    assert D(november["opening_amount"]) == 500
    assert D(november["adjustment_amount"]) == -500
    assert D(november["closing_amount"]) == 0
    december = api(e, "get", "/balances?month=2026-12-01&status=CANCELLED")["items"][0]
    assert all(
        D(december[key]) == 0 for key in ("opening_amount", "adjustment_amount", "closing_amount")
    )
    activity = api(e, "get", f"/references/{shipment['id']}/activity")
    assert activity["provisions"][0]["status"] == "CANCELLED"
    history = api(e, "get", "/history?action=PROVISION_CANCELLED")
    assert history["total"] == 1
    assert any(
        change["field"] == "reason" and change["after"] == november["cancellation_reason"]
        for change in history["items"][0]["changes"]
    )
    cancel(e, row, month="2026-11-01", expected=409)
    inv = invoice(e, shipment, "150", month="2026-11-01", issue_date="2026-11-01")
    assert D(inv["applied_amount"]) == 0
    assert D(inv["pending_amount"]) == 150
    # A replacement is a new cost line, never a resurrected old provision.
    new = provision(e, shipment, "100", month="2026-11-01", line=2)
    assert new["id"] != row["id"]
    assert new["status"] == "CLOSED"
    visible = balances(e, "2026-11-01")
    assert [item["status"] for item in visible["items"]] == ["CLOSED"]


def test_protect_movements_closed_periods_and_permissions(local_financial_environment):
    e = local_financial_environment
    shipment = create_shipment(e)
    p = provision(e, shipment, "600")
    for role in ["one", "two", "manager"]:
        cancel(e, p, role=role, expected=403)
    cancel(e, p, expected=409, expected_version=999)
    cancel(e, p, month="2026-09-01", expected=422)
    cancel(e, p, expected=422, reason="  ")
    invoice(e, shipment, "100")
    current = balances(e)["items"][0]
    assert current["current_status"] == "PARTIALLY_MATCHED" and not current["can_cancel"]
    cancel(e, current, expected=409)
    other = provision(e, create_shipment(e), "100")
    now = datetime.now(UTC)
    with e["admin_engine"].begin() as conn:
        conn.execute(
            AccountingPeriod.__table__.update()
            .where(AccountingPeriod.period_month == date(2026, 10, 1))
            .values(
                status="CLOSED",
                cutoff_at=now,
                closed_at=now,
                closed_by_id=e["users"]["admin"]["id"],
            )
        )
    cancel(e, other, expected=409)
    assert D(balances(e)["totals"][0]["closing_amount"]) == 600


def test_cancel_draft_never_creates_accrual(local_financial_environment):
    e = local_financial_environment
    shipment = create_shipment(e)
    draft = provision(e, shipment, "175", approve=False)
    cancelled = cancel(e, draft, month="2026-11-01")
    assert cancelled["status"] == "CANCELLED"
    assert balances(e)["items"][0]["status"] == "DRAFT"
    for month in ["2026-10-01", "2026-11-01", "2026-12-01"]:
        if month == "2026-10-01":
            b = balances(e, month)["items"][0]
        else:
            assert balances(e, month)["total"] == 0
            b = api(e, "get", f"/balances?month={month}&status=CANCELLED")["items"][0]
        assert all(
            D(b[key]) == 0
            for key in ("opening_amount", "new_amount", "adjustment_amount", "closing_amount")
        )
