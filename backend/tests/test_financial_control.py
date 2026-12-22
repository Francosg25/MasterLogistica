"""Control totals, queues, accounting cutoffs and role isolation."""

from decimal import Decimal
from uuid import UUID

import pytest

from app.models import InvoiceLine
from tests.test_finance import api, invoice, provision
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

pytest_plugins = ["tests.test_integration"]
D = Decimal
MONTH = "2026-10-01"


@pytest.fixture(
    params=[
        "local_financial_environment",
        pytest.param("environment", marks=pytest.mark.integration),
    ],
    ids=["sqlite", "postgresql"],
)
def env(request):
    return request.getfixturevalue(request.param)


def summary(e, month=MONTH, role="finance", currency="USD"):
    response = e["client"].get(
        "/api/v1/workspace/overview", params={"month": month}, headers=e["headers"](role)
    )
    assert response.status_code == 200, response.text
    control = response.json()["financial_control"]
    return control, next(c for c in control["currencies"] if c["currency"] == currency)


def detail(e, queue, month=MONTH, role="finance", currency="USD", expected=200, **params):
    r = e["client"].get(
        "/api/v1/workspace/financial-review",
        params={"month": month, "queue": queue, "currency": currency, **params},
        headers=e["headers"](role),
    )
    assert r.status_code == expected, r.text
    return r.json()


def test_financial_control_reconciles_amounts_bu_accounts_and_queues(env):
    e = env
    own = create_shipment(e, company_code="MXG", business_unit="M23")
    other = create_shipment(e, "two", company_code="MXG", business_unit="M01")
    third = create_shipment(e, company_code="MXG", business_unit="M19")
    detached = create_shipment(e, "two", company_code="MXG", business_unit="M01")
    peso = create_shipment(e, "two", company_code="MXG", business_unit="M01")
    provision(e, own, amount="60", month="2026-06-01")
    provision(e, third, amount="80", month=MONTH)
    provision(e, peso, amount="1000", month=MONTH, currency="MXN")
    inv = invoice(
        e,
        own,
        number="DEMO-PART",
        company_code="MXG",
        lines=[
            {
                "reference": own["reference_raw"],
                "charge_code": "FREIGHT",
                "net_amount": "100",
                "account_code": "001",
            },
            {
                "reference": other["reference_raw"],
                "charge_code": "FREIGHT",
                "net_amount": "100",
                "account_code": "001",
            },
            {"reference": detached["reference_raw"], "charge_code": "FREIGHT", "net_amount": "20"},
        ],
    )
    with e["admin_engine"].begin() as conn:
        conn.execute(
            InvoiceLine.__table__.update()
            .where(InvoiceLine.id == UUID(inv["lines"][2]["id"]))
            .values(shipment_id=None)
        )
    invoice(
        e,
        third,
        number="DEMO-REPEAT",
        company_code="MXG",
        lines=[
            {
                "reference": third["reference_raw"],
                "charge_code": "FREIGHT",
                "net_amount": "30",
                "account_code": "002",
            },
            {
                "reference": third["reference_raw"],
                "charge_code": "FREIGHT",
                "net_amount": "30",
                "account_code": "002",
            },
        ],
    )
    invoice(e, peso, amount="50", number="DEMO-PESO", currency="MXN", company_code="MXG")
    control, usd = summary(e)
    assert control["can_read_invoices"] and control["period_status"] == "OPEN"
    assert D(usd["provisioned"]) == 80
    assert D(usd["invoiced"]) == 280 and D(usd["applied"]) == 120 and D(usd["balance"]) == 20
    assert usd["invoice_count"] == 2 and usd["pending_invoices"] == 1
    assert {x["key"]: D(x["amount"]) for x in usd["accounts"]} == {
        "001": D(200),
        "002": D(60),
        "__unassigned__": D(20),
    }
    assert sum(D(x["amount"]) for x in usd["business_units"]) == 280
    for q, n, amount in [
        ("pending", 3, 160),
        ("partial", 1, 40),
        ("unapplied", 2, 120),
        ("unlinked", 1, 20),
        ("unprovisioned", 1, 100),
        ("repeated", 2, 60),
        ("account", 1, 20),
        ("live", 1, 20),
        ("aged", 0, 0),
    ]:
        assert usd["queues"][q]["count"] == n and D(usd["queues"][q]["amount"]) == amount, q
        page = detail(e, q)
        assert page["total"] == n and sum(D(x["amount"]) for x in page["items"]) == amount
    assert detail(e, "pending", limit=1, offset=1)["total"] == 3
    assert detail(e, "pending", owner=other["owner_id"])["total"] == 1
    assert detail(e, "pending", owner="unassigned")["total"] == 1
    assert detail(e, "pending", q=inv["invoice_number"])["total"] == 3
    assert detail(e, "pending", q="not-present")["total"] == 0
    _, mxn = summary(e, currency="MXN")
    assert D(mxn["balance"]) == 950 and D(mxn["invoiced"]) == 50
    own_summary, own_usd = summary(e, role="one")
    assert not own_summary["can_read_invoices"] and "pending" not in own_usd["queues"]
    assert not own_usd["accounts"] and D(own_usd["invoiced"]) == 0
    assert detail(e, "pending", role="one", expected=403)
    assert detail(e, "live", role="one", currency="MXN")["total"] == 0
    assert detail(e, "live", owner=other["owner_id"], role="one", currency="MXN")["total"] == 0
    detail(e, "live", owner="invalid", expected=422)


def test_age_and_cancellation_follow_cutoff_not_current_status(env):
    e = env
    own = create_shipment(e)
    provision(e, own, "100", month="2026-06-01")
    _, june = summary(e, month="2026-06-01")
    assert june["queues"]["aged"]["count"] == 0
    _, october = summary(e)
    assert october["queues"]["aged"]["count"] == 1
    assert detail(e, "aged")["items"][0]["age_days"] > 60
    inv = invoice(e, own, "100", month=MONTH, number="DEMO-REVERSE")
    api(e, "post", "/periods?period_month=2026-11-01", expected=201)
    api(
        e,
        "post",
        f"/invoices/{inv['id']}/cancel",
        {
            "expected_version": inv["row_version"],
            "period_month": "2026-11-01",
            "reason": "Prueba de reversión",
        },
    )
    _, october = summary(e)
    _, november = summary(e, month="2026-11-01")
    assert (
        D(october["balance"]) == 0
        and D(october["invoiced"]) == 100
        and D(october["applied"]) == 100
    )
    assert D(november["balance"]) == 100 and D(november["invoiced"]) == 0
    assert november["queues"]["aged"]["count"] == 1 and november["queues"]["pending"]["count"] == 0


def test_previous_pending_and_multi_bu_exact_split(env):
    e = env
    row = create_shipment(e, reference_raw="RM1-0001SI26-M19/M23-MAT", business_unit="M19")
    invoice(e, row, amount="3.0001", month="2026-09-01", issue_date="2026-09-01", number="DEMO-SEP")
    invoice(e, row, amount="7.0001", month=MONTH, number="DEMO-OCT")
    _, october = summary(e)
    assert D(october["invoiced"]) == D("7.0001")
    assert D(october["queues"]["pending"]["amount"]) == D("10.0002")
    assert october["pending_invoices"] == 2
    assert {r["key"]: D(r["amount"]) for r in october["business_units"]} == {
        "M19": D("3.5001"),
        "M23": D("3.5000"),
    }
    detail(e, "pending", month="2026-10-15", expected=422)
