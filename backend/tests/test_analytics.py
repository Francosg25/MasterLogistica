from datetime import date
from decimal import Decimal
from uuid import UUID

import pytest
from sqlalchemy.orm import Session

from app import analytics
from app.models import InvoiceLine, Shipment, Supplier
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


def invoice_details(env, role="finance", expected=200, columns=None, **filters):
    path = "/api/v1/analytics/invoices"
    options = dict(
        headers=env["headers"](role),
        params={"from_month": "2026-10-01", "to_month": "2026-10-01", **filters},
    )
    response = (
        env["client"].get(path, **options)
        if columns is None
        else env["client"].post(f"{path}/query", json=columns, **options)
    )
    assert response.status_code == expected, response.text
    return response.json()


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
    assert Decimal(by(data, "reference")[air["reference_raw"]]["billing"]["billed"]) == 100

    for category, key in [
        ("reference", air["reference_raw"]),
        ("business_unit", "M23"),
        ("operation", "SI"),
        ("concept", "FREIGHT"),
        ("supplier", registered["supplier_name"]),
        ("status", air["status"]),
    ]:
        detail = invoice_details(env, category=category, category_key=key, company="MXG")
        assert detail["total"] == 1
        item = detail["items"][0]
        assert item["id"] == registered["id"]
        assert Decimal(item["net_amount"]) == 325
        billing = by(data, category)[key]["billing"]
        assert Decimal(item["selection"]["net_amount"]) == Decimal(billing["billed"])
        assert Decimal(item["selection"]["applied_amount"]) == Decimal(billing["applied"])
    detail = invoice_details(env, category="reference", category_key=air["reference_raw"])
    assert set(detail["items"][0]["selection"]["line_ids"]) == {
        line["id"] for line in registered["lines"] if line["reference"] == air["reference_raw"]
    }
    assert (
        invoice_details(env, business_unit="M23", category="operation", category_key="SI")["total"]
        == 0
    )
    assert invoice_details(env, currency="MXN")["total"] == 0
    invoice_details(env, role="one", expected=403)
    invoice_details(env, category="reference", expected=422)

    # Column choices and amounts follow the same invoice lines as the breakdown.
    columns = {"filters": {"business_unit": ["M23"], "shipment_status": [air["status"]]}}
    filtered_invoices = invoice_details(
        env,
        columns=columns,
        q=registered["supplier_name"].lower(),
        company_code="MXG",
        status=registered["status"],
        charge_code="FREIGHT",
    )
    assert filtered_invoices["total"] == 1
    assert Decimal(filtered_invoices["items"][0]["selection"]["net_amount"]) == 100
    assert invoice_details(env, columns=columns, q=sea["reference_raw"])["total"] == 0
    assert invoice_details(env, columns=columns, company_code="MXT")["total"] == 0
    assert invoice_details(env, columns=columns, status="REJECTED")["total"] == 0
    assert (
        invoice_details(
            env, columns={"filters": {"business_unit": ["M23"], "operation_code": ["SI"]}}
        )["total"]
        == 0
    )
    operations = invoice_details(env, columns={**columns, "values_for": "operation_code"})
    assert operations["values"] == [{"value": "AI", "display": "AI"}]
    units = invoice_details(env, columns={**columns, "values_for": "business_unit"})
    assert {row["value"] for row in units["values"]} == {"M23", "M01"}
    amounts = invoice_details(env, columns={**columns, "values_for": "net_amount"})
    assert [Decimal(row["display"]) for row in amounts["values"]] == [100]
    filters = {**columns["filters"], "net_amount": [amounts["values"][0]["value"]]}
    assert invoice_details(env, columns={"filters": filters})["total"] == 1
    refs = invoice_details(env, columns={"filters": filters, "values_for": "reference"})
    assert [row["value"] for row in refs["values"]] == [air["reference_raw"]]
    filters["business_unit"] = ["M01"]
    assert invoice_details(env, columns={"filters": filters})["total"] == 0
    assert invoice_details(env, currency="", to_month="2026-11-01")["total"] == 2
    invoice_details(env, role="one", expected=403, columns={"values_for": "reference"})

    filtered = overview(env, business_unit="M01", company="MXG", operation_code="SEA IMPO")
    assert filtered["summary"]["operations"] == 1
    assert Decimal(filtered["summary"]["billing"]["billed"]) == 225
    assert Decimal(filtered["provisions"]["balance"]) == 0
    multiple = {
        "business_unit": ["M01", "M23"],
        "operation_code": ["AIR IMPO", "SI"],
        "company": "MXG",
    }
    assert overview(env, **multiple)["summary"]["operations"] == 2
    reference = f" {air['reference_raw'][:-1].lower()} "
    result = overview(env, **multiple, reference=reference)
    assert result["summary"]["operations"] == 1
    assert Decimal(result["summary"]["billing"]["billed"]) == 100
    assert Decimal(result["provisions"]["balance"]) == 50
    assert set(by(result, "reference")) == {air["reference_raw"]}
    assert by(result, "reference")[air["reference_raw"]]["operations"] == 1
    detail = invoice_details(env, **multiple, reference=reference)
    assert detail["total"] == 1
    assert Decimal(detail["items"][0]["selection"]["net_amount"]) == 100
    assert overview(env, role="one", reference=sea["reference_raw"])["summary"]["operations"] == 0
    assert overview(env, reference="%_")["summary"]["billing"]["invoices"] == 0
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
    assert Decimal(invoice_details(env)["items"][0]["selection"]["applied_amount"]) == 300
    november = overview(env, end="2026-11-01")
    assert november["summary"]["billing"]["invoices"] == 0
    assert invoice_details(env, to_month="2026-11-01")["total"] == 0
    assert Decimal(november["provisions"]["balance"]) == 350
    assert november["provisions"]["live"] == 2


def test_analytics_grains_scopes_currency_and_cancellation(local_financial_environment):
    split_invoice_case(local_financial_environment)


@pytest.mark.integration
def test_analytics_uses_production_database_and_roles(environment):
    split_invoice_case(environment)


def test_analytics_validates_periods_and_returns_zero_for_empty_selection(
    local_financial_environment,
    monkeypatch,
):
    env = local_financial_environment
    overview(env, start="2026-11-01", end="2026-10-01", expected=422)
    overview(env, start="2026-11-02", end="2026-11-01", expected=422)
    overview(env, start="2025-11-01", end="2026-11-01", expected=422)
    overview(env, currency="JPY", expected=422)
    overview(env, operation_code="FAKE", expected=422)

    class TodayInMarch(date):
        @classmethod
        def today(cls):
            return cls(2027, 3, 15)

    monkeypatch.setattr(analytics, "date", TodayInMarch)
    create_shipment(env, company_code="MXG", ship_date="2026-11-04")
    create_shipment(env, company_code="MXG", ship_date="2027-03-04")
    create_shipment(env, company_code="MXG", ship_date="2027-04-04")
    response = env["client"].get(URL, headers=env["headers"]("manager"))
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["from_month"] == "2027-01-01" and result["to_month"] == "2027-03-01"
    assert [row["operations"] for row in result["trend"]] == [0, 0, 1]
    empty = overview(env, company="MXT")
    assert empty["summary"]["operations"] == empty["summary"]["billing"]["invoices"] == 0
    assert Decimal(empty["provisions"]["balance"]) == 0


def test_invoice_details_sort_across_pages_and_include_legacy_reference(
    local_financial_environment,
):
    env = local_financial_environment
    shipment = create_shipment(env, company_code="MXG")
    legacy = invoice(env, shipment, number="LEGACY-2", company_code="MXG", amount="2.1250")
    current = invoice(env, shipment, number="CURRENT-10", company_code="MXG", amount="10.0001")
    with Session(env["admin_engine"]) as session, session.begin():
        session.get(InvoiceLine, UUID(legacy["lines"][0]["id"])).shipment_id = None

    filters = {"category": "reference", "category_key": shipment["reference_raw"], "limit": 1}
    descending = invoice_details(env, **filters)
    assert descending["total"] == 2 and descending["items"][0]["id"] == current["id"]
    ascending = invoice_details(env, sort_direction="asc", **filters)["items"][0]
    assert ascending["id"] == legacy["id"]
    assert ascending["lines"][0]["reference"] == shipment["reference_raw"]
    assert Decimal(ascending["selection"]["pending_amount"]) == Decimal("2.1250")
    assert invoice_details(env, offset=1, **filters)["items"][0]["id"] == legacy["id"]
    assert invoice_details(env, reference=shipment["reference_raw"].lower())["total"] == 2


def test_dicex_group_drills_down_without_merging_ledger_accounts(local_financial_environment):
    env = local_financial_environment
    shipment = create_shipment(env, company_code="MXG")
    names = ["DICEX S.A DE C.V.", "DICEX LOGISTICA S.A. DE C.V.", "DICEX NORTE"]
    with Session(env["admin_engine"]) as session, session.begin():
        suppliers = [Supplier(code=f"S-{i}", legal_name=name) for i, name in enumerate(names)]
        session.add_all(suppliers)
        session.flush()
        ids = [s.id for s in suppliers]

    provision({**env, "supplier_id": ids[0]}, shipment, amount="49000")
    for i, amount in enumerate(["48337.75", "739.46", "4.12"]):
        invoice(
            env,
            shipment,
            number=f"D-{i}",
            supplier_id=str(ids[i]),
            amount=amount,
            company_code="MXG",
        )
    groups = by(overview(env), "supplier")
    assert set(groups) == {"DICEX", "DICEX NORTE"}
    assert groups["DICEX"]["billing"]["invoices"] == 2
    assert Decimal(groups["DICEX"]["billing"]["billed"]) == Decimal("49077.21")
    assert Decimal(groups["DICEX"]["billing"]["applied"]) == Decimal("48337.75")
    for options in (
        {"category": "supplier", "category_key": "DICEX"},
        {"columns": {"filters": {"supplier_name": ["DICEX"]}}},
    ):
        detail = invoice_details(env, **options)
        assert detail["total"] == 2
        assert {row["supplier_name"] for row in detail["items"]} == set(names[:2])

    report = api(env, "get", "/report?month=2026-10-01")
    assert report["balances"][0]["supplier_group"] == "DICEX"
    assert report["movements"][0]["supplier_group"] == "DICEX"
    pending = {row["invoice_number"]: row for row in report["pending_invoices"]}
    assert pending["D-1"]["supplier_group"] == "DICEX"
    assert pending["D-1"]["supplier_name"] == names[1]
    assert pending["D-1"]["invoice_id"] != pending["D-2"]["invoice_id"]
    assert pending["D-2"]["supplier_group"] == names[2]
    csv = api(env, "get", "/report.csv?month=2026-10-01")
    assert names[1] in csv and "Grupo proveedor" in csv


def test_pending_report_retains_legacy_reference_with_permission_scope(local_financial_environment):
    env = local_financial_environment
    shipment = create_shipment(env, company_code="MXG")
    legacy = invoice(env, shipment, number="LEGACY", company_code="MXG", amount="2.1250")
    with Session(env["admin_engine"]) as session, session.begin():
        session.get(InvoiceLine, UUID(legacy["lines"][0]["id"])).shipment_id = None
    path = "/report?month=2026-10-01&q=" + shipment["reference_raw"]
    assert api(env, "get", path)["pending_invoices"][0]["reference"] == shipment["reference_raw"]
    assert not api(env, "get", path, role="one")["pending_invoices"]
