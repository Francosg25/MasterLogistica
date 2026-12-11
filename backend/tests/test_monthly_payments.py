import base64
from decimal import Decimal

import pytest
from sqlalchemy import func, select, text

from app.models import InvoicePayment, ReconciliationLog
from app.payment_excel import HEADERS, read_payments
from app.xlsx import open_workbook, simple_workbook
from tests.test_finance import api, invoice, provision
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

pytest_plugins = ["tests.test_integration"]
D = Decimal


@pytest.fixture(
    params=[
        "local_financial_environment",
        pytest.param("environment", marks=pytest.mark.integration),
    ]
)
def ledger(request):
    return request.getfixturevalue(request.param)


def report(e, month="2027-01", **filters):
    from urllib.parse import urlencode

    query = {"month": month + "-01", "company": "JE_MX", "currency": "USD", **filters}
    return api(e, "get", "/payments/close?" + urlencode(query))


def add_invoice(e, shipment, folio, amount, *, month="2027-01", currency="USD"):
    return invoice(
        e,
        shipment,
        number=folio,
        month=month + "-01",
        issue_date=month + "-01",
        currency=currency,
        lines=[
            {"reference": shipment["reference_raw"], "charge_code": "BROKER", "net_amount": amount}
        ],
    )


def confirm(e, inv, amount, day="2027-01-31", evidence="CXP-enero", version=None, expected=200):
    return api(
        e,
        "post",
        "/payments/invoices/" + inv["id"],
        {"as_of": day, "paid_amount": amount, "evidence": evidence, "expected_version": version},
        expected=expected,
    )


def record(e, data, expected=200):
    return api(
        e,
        "post",
        "/payments/close/record?month=2027-01-01&company=JE_MX&currency=USD",
        {
            "fingerprint": data["fingerprint"],
            "revision": (data["recorded"] or {}).get("revision", 0),
        },
        expected=expected,
    )


def test_close_uses_verified_outstanding_and_actual_prior_close(ledger):
    e = ledger
    shipment = create_shipment(e)
    provision(e, shipment, "500", "2026-12-01")
    provision(e, shipment, "600", "2027-01-01", line=2)
    provision(e, shipment, "999", "2027-01-01", currency="MXN", line=3)
    paid = add_invoice(e, shipment, "PAGADA", "200.1001")
    unpaid = add_invoice(e, shipment, "ABIERTA", "100.0002")
    partial = add_invoice(e, shipment, "PARCIAL", "350.2210")
    add_invoice(e, shipment, "F-ANTERIOR", "2500", month="2026-12")
    pending = report(e)
    assert pending["counts"]["UNVERIFIED"] == 3 and pending["result"] is None
    record(e, pending, 409)
    confirm(e, paid, "200.1001")
    confirm(e, unpaid, "0")
    confirm(e, partial, "50.0009")
    current = report(e)
    assert current["counts"] == {"UNVERIFIED": 0, "PARTIAL": 1, "UNPAID": 1, "PAID": 1}
    assert D(current["billed"]) == D("650.3213")
    assert D(current["outstanding"]) == D("400.2203")
    assert D(current["prior_provision"]) == 500 and D(current["provision"]) == 1100
    assert D(current["result"]) == D("1000.2203")
    assert report(e, company="OTHER")["total"] == 0
    assert D(report(e, currency="MXN")["result"]) == 999
    assert report(e, q="PARCIAL")["result"] == current["result"]
    assert report(e, scope="portfolio")["total"] == 4
    record(e, pending, 409)
    assert record(e, current) == record(e, current) == {"revision": 1}
    confirm(e, partial, "350.2210", "2027-02-02", "CXP-febrero")
    assert report(e)["fingerprint"] == current["fingerprint"]
    feb = report(e, "2027-02", scope="portfolio", q="PARCIAL")
    assert feb["items"][0]["status"] == "PAID" and D(feb["result"]) == 0
    confirm(e, partial, "51.0009", version=1)
    amended = report(e)
    assert D(amended["recorded"]["result"]) == D("1000.2203")
    assert D(amended["result"]) == D("999.2203")
    assert record(e, amended) == {"revision": 2}
    with e["app"].state.session_factory() as session:
        assert (
            session.scalar(
                select(func.count())
                .select_from(ReconciliationLog)
                .where(ReconciliationLog.event_type == "MONTHLY_EXPENSE_RECORDED")
            )
            == 2
        )


def test_payment_evidence_is_independent_of_provision_and_respects_permissions(ledger):
    e = ledger
    shipment = create_shipment(e)
    provision(e, shipment, "100", "2027-01-01")
    inv = invoice(e, shipment, amount="100", month="2027-01-01", issue_date="2027-01-08")
    assert D(inv["applied_amount"]) == 100
    assert report(e)["items"][0]["status"] == "UNVERIFIED"
    confirm(e, inv, "181", expected=422)
    confirm(e, inv, "20", day="2027-01-01", expected=422)
    confirm(e, inv, "40", day="2027-01-10")
    confirm(e, inv, "30", expected=422)
    confirm(e, inv, "50", day="2027-01-10", expected=409)
    confirm(e, inv, "50", day="2027-01-10", version=1)
    assert D(report(e)["outstanding"]) == 130  # 100 + 80 in taxes, minus 50 paid.
    api(
        e,
        "get",
        "/payments/close?month=2027-01-01&company=JE_MX&currency=USD",
        role="one",
        expected=403,
    )
    api(
        e,
        "post",
        f"/payments/invoices/{inv['id']}",
        {"as_of": "2027-01-31", "paid_amount": "0", "evidence": "Prueba"},
        role="manager",
        expected=403,
    )
    with e["admin_engine"].begin() as conn:
        conn.execute(
            text(
                "UPDATE accounting_periods SET status='CLOSING', cutoff_at=CURRENT_TIMESTAMP "
                "WHERE period_month='2027-01-01'"
            )
        )
    confirm(e, inv, "180", expected=409)


def test_payment_excel_is_atomic_replayable_and_preserves_leading_zeros(ledger):
    e = ledger
    shipment = create_shipment(e)
    inv = add_invoice(e, shipment, "000341", "25.0501")
    other = add_invoice(e, shipment, "F-342", "50")
    url = "/api/v1/finance/payments/worksheet?company=JE_MX&currency=USD"
    headers = {**e["headers"]("finance"), "content-type": "application/octet-stream"}
    template = e["client"].get(url + "&month=2027-01-01", headers=headers)
    assert template.status_code == 200
    with open_workbook(template.content) as book:
        assert {row[1].get("C") for row in book.rows("Pagos")} == {"Factura", "000341", "F-342"}

    def post(rows):
        return e["client"].post(
            url, content=simple_workbook("Pagos", [HEADERS, *rows]), headers=headers
        )

    one = ["JE_MX", inv["supplier_name"], "000341", "USD", "", "2027-01-31", "5.0001", "Estado CXP"]
    two = ["JE_MX", other["supplier_name"], "F-342", "USD", "", "2027-01-31", "50", "Pago 2"]
    assert post([one, [*two[:6], "55", two[7]]]).status_code == 422
    assert report(e)["counts"]["UNVERIFIED"] == 2
    assert post([one, [*one[:6], "9", one[7]]]).status_code == 409
    assert report(e)["counts"]["UNVERIFIED"] == 2
    assert post([one, two[:4]]).json() == {"saved": 1, "unchanged": 0}
    assert post([one, two]).json() == {"saved": 1, "unchanged": 1}
    assert post([one, two]).json() == {"saved": 0, "unchanged": 2}
    assert D(report(e)["result"]) == D("20.05")
    with e["app"].state.session_factory() as session:
        assert session.scalar(select(func.count()).select_from(InvoicePayment)) == 2
    assert post([["MXT", *two[1:]]]).status_code == 422


def test_payment_sheet_requires_explicit_ap_columns():
    with pytest.raises(ValueError, match="Pagado acumulado"):
        read_payments(simple_workbook("CONSOLIDADO 2026", [["INVOICE DATE", "PAGO A TERCEROS"]]))


def test_week_links_company_supplier_and_folio_and_monthly_coverage_is_explicit(ledger):
    e = ledger
    ship = create_shipment(e, company_code="MXG")

    def bill(number, value):
        return invoice(
            e,
            ship,
            month="2027-01-01",
            number=number,
            company_code="MXG",
            issue_date="2027-01-01",
            lines=[
                {"reference": ship["reference_raw"], "charge_code": "FREIGHT", "net_amount": value}
            ],
        )

    first, second, third = bill("B-0024", "100.0401"), bill("66001", "50"), bill("PEND", "80")
    prefix = "Semana 05.zip/Semana 05/MXG/Agente/"
    issuer = first["supplier_name"]
    xml = (
        f'<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" TipoDeComprobante="I" '
        f'Serie="B" Folio="0024"><c:Emisor Nombre="{issuer}"/></c:Comprobante>'
    ).encode()
    layout = simple_workbook(
        "Layout",
        [["MXT/MXG", "SUPPLIER", "INVOICE #", "REFERENCIA"], ["MXG", issuer, "66001", "REF-77"]],
    )

    def attachment(path, binary=None):
        return {
            "path": prefix + path,
            "content": base64.b64encode(binary).decode() if binary else None,
        }

    data = {
        "as_of": "2027-01-30",
        "company": "MXG",
        "currency": "USD",
        "files": [
            attachment("B-0024.xml", xml),
            attachment("B-0024.pdf"),
            attachment("POD B-0024.pdf"),
            attachment("Layout.xlsx", layout),
            attachment("REF-77.pdf"),
            attachment("soportes.zip/PEND.pdf"),
            attachment("CANCELLED PEND.pdf"),
            {"path": "Semana 05/MXT/Agente/PEND.pdf"},
        ],
    }
    preview = api(e, "post", "/payments/weeks/preview", data)
    assert {r["id"] for r in preview["rows"]} == {first["id"], second["id"]}
    assert any("soportes.zip" in f["path"] for f in preview["review"])
    assert report(e, company="MXG")["counts"]["UNVERIFIED"] == 3
    confirm_data = {
        **data,
        "selected": [r["id"] for r in preview["rows"]],
        "fingerprint": preview["fingerprint"],
    }
    api(
        e, "post", "/payments/weeks/confirm", {**confirm_data, "fingerprint": "stale"}, expected=409
    )
    assert api(e, "post", "/payments/weeks/confirm", confirm_data)["saved"] == 2
    assert api(e, "post", "/payments/weeks/confirm", confirm_data)["unchanged"] == 2
    close = report(e, company="MXG")
    assert close["counts"]["UNVERIFIED"] == 1 and close["result"] is None
    url = "/payments/close/confirm-unpaid?month=2027-01-01&company=MXG&currency=USD"
    coverage = {
        "all_weeks_reviewed": True,
        "evidence": "Semanas 1–5 verificadas",
        "fingerprint": close["fingerprint"],
    }
    api(e, "post", url, {**coverage, "all_weeks_reviewed": False}, expected=422)
    assert api(e, "post", url, coverage)["saved"] == 1
    closed = report(e, company="MXG")
    assert D(closed["result"]) == 80
    assert {r["id"] for r in closed["items"] if r["status"] == "UNPAID"} == {third["id"]}
    assert (
        api(e, "get", "/payments/invoices/" + first["id"] + "/history")[0]["as_of"] == "2027-01-30"
    )
