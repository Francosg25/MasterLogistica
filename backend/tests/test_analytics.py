from decimal import Decimal
from uuid import UUID

import pytest
from sqlalchemy.orm import Session

from app.models import Shipment
from tests.test_finance import api, invoice, provision
from tests.test_integration import create_shipment
from tests.test_integration import database as database
from tests.test_integration import environment as environment
from tests.test_local import local_financial_environment as local_financial_environment

URL = "/api/v1/analytics/overview"


def overview(env, role="manager", start="2026-10-01", end="2026-10-01", expected=200, **filters):
    response = env["client"].get(
        URL,
        headers=env["headers"](role),
        params={
            "from_month": start,
            "to_month": end,
            **filters,
        },
    )
    assert response.status_code == expected, response.text
    return response.json()


def by(data, dimension):
    return {row["key"]: row for row in data["breakdowns"][dimension]}


def split_invoice_case(env):
    air = create_shipment(
        env, company_code="MXG", business_unit="M23", operation_code="AI", ship_date="2026-10-03"
    )
    sea = create_shipment(
        env,
        "two",
        company_code="MXG",
        business_unit="M01",
        operation_code="SI",
        ship_date="2026-10-05",
    )
    land = create_shipment(
        env,
        "two",
        company_code="MXT",
        business_unit="M46",
        operation_code="LI",
        ship_date="2026-11-10",
        status="DELIVERED",
    )
    create_shipment(env, company_code="MXG", ship_date="2026-10-02", status="CANCELLED")
    create_shipment(env, company_code="MXG")  # Without a shipping date.
    with Session(env["admin_engine"]) as session, session.begin():
        session.get(Shipment, UUID(sea["id"])).operation_code = " SEA IMPO "
    provision(env, air, amount="150", month="2026-09-01")
    provision(env, sea, amount="200")
    provision(env, land, amount="1200", month="2026-11-01", currency="MXN")
    registered = invoice(
        env,
        air,
        company_code="MXG",
        lines=[
            {
                "reference": row["reference_raw"],
                "charge_code": "FREIGHT",
                "net_amount": amount,
                "tax_amount": "10",
            }
            for row, amount in [(air, "70"), (air, "30"), (sea, "225")]
        ],
    )
    invoice(env, land, company_code="MXT", currency="MXN", month="2026-11-01", amount="1000")

    data = overview(env, start="2026-09-01", end="2026-11-01")
    assert data["summary"]["operations"] == 3
    assert [r["operations"] for r in data["trend"]] == [0, 2, 1]
    assert [Decimal(r["billing"]["billed"]) for r in data["trend"]] == [0, 325, 0]
    billing = data["summary"]["billing"]
    assert billing["invoices"] == 1 and Decimal(billing["billed"]) == 325
    assert Decimal(billing["applied"]) == 300
    assert Decimal(data["provisions"]["balance"]) == 50
    assert [data["provisions"][key] for key in ("live", "partial", "settled")] == [1, 1, 1]
    units = by(data, "business_unit")
    assert Decimal(units["M01"]["billing"]["billed"]) == 225
    assert Decimal(units["M23"]["billing"]["billed"]) == 100
    assert units["M01"]["billing"]["invoices"] == units["M23"]["billing"]["invoices"] == 1
    assert set(by(data, "operation")) == {"SI", "AI", "LI"}
    assert by(data, "status")["DELIVERED"]["operations"] == 1

    filtered = overview(env, business_unit="M01", company="MXG", operation_code="SEA IMPO")
    assert filtered["summary"]["operations"] == 1
    assert Decimal(filtered["summary"]["billing"]["billed"]) == 225
    assert Decimal(filtered["provisions"]["balance"]) == 0
    assert overview(env, business_unit="M01", company="MXT")["summary"]["billing"]["invoices"] == 0
    pesos = overview(env, start="2026-09-01", end="2026-11-01", currency="MXN")
    assert pesos["summary"]["operations"] == data["summary"]["operations"]
    assert Decimal(pesos["summary"]["billing"]["billed"]) == 1000
    assert Decimal(pesos["provisions"]["balance"]) == 200
    assert by(pesos, "business_unit")["M46"]["billing"]["invoices"] == 1

    operator = overview(env, role="one", start="2026-09-01", end="2026-11-01")
    assert operator["operations_scope"] == operator["provisions_scope"] == "own"
    assert operator["summary"]["operations"] == 1
    assert operator["summary"]["billing"] is None
    assert operator["breakdowns"]["supplier"] == []
    assert all(row["billing"] is None for row in operator["trend"])
    assert set(by(operator, "business_unit")) == {"M23"}

    api(
        env,
        "post",
        f"/invoices/{registered['id']}/cancel",
        {
            "expected_version": registered["row_version"],
            "period_month": "2026-11-01",
            "reason": "Prueba del cierre histórico",
        },
    )
    october = overview(env)
    assert Decimal(october["summary"]["billing"]["billed"]) == 325
    assert Decimal(october["provisions"]["balance"]) == 50
    november = overview(env, end="2026-11-01")
    assert november["summary"]["billing"]["invoices"] == 0
    assert Decimal(november["provisions"]["balance"]) == 350
    assert november["provisions"]["live"] == 2


def test_analytics_grains_scopes_currency_and_cancellation(local_financial_environment):
    split_invoice_case(local_financial_environment)


@pytest.mark.integration
def test_analytics_uses_production_database_and_roles(environment):
    split_invoice_case(environment)


def test_analytics_validates_periods_and_returns_zero_for_empty_selection(
    local_financial_environment,
):
    env = local_financial_environment
    overview(env, start="2026-11-01", end="2026-10-01", expected=422)
    overview(env, start="2026-11-02", end="2026-11-01", expected=422)
    overview(env, start="2025-11-01", end="2026-11-01", expected=422)
    overview(env, currency="JPY", expected=422)
    overview(env, operation_code="FAKE", expected=422)
    create_shipment(env, company_code="MXG", ship_date="2026-11-04")
    response = env["client"].get(URL, headers=env["headers"]("manager"))
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["from_month"] == "2026-06-01" and result["to_month"] == "2026-11-01"
    assert len(result["trend"]) == 6 and result["trend"][-1]["operations"] == 1
    empty = overview(env, company="MXT")
    assert empty["summary"]["operations"] == empty["summary"]["billing"]["invoices"] == 0
    assert Decimal(empty["provisions"]["balance"]) == 0
