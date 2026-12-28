import base64
import io
from zipfile import ZipFile

from sqlalchemy import select

from app.local_schema import initialize_local
from app.models import SimulationCatalog
from app.tariff_excel import read_rates
from tests.test_finance import api, invoice
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment
from tests.test_provision_import import download_template, excel

URL = "/provisions/tariffs"
SIM = "/provisions/simulation?month=2026-10-01"
RATE = dict(
    company="MXG",
    supplier="Test Freight",
    operation="AI",
    concept="FREIGHT",
    origin="X",
    destination="Y",
    start="2026-01",
    end="2026-12",
    price="2.005",
    currency="USD",
    unit="KG",
    source="",
)


def test_catalog_is_versioned_and_does_not_post(local_financial_environment):
    e = local_financial_environment
    assert api(e, "get", SIM)["catalog"]["revision"] == 0
    payload = dict(revision=0, rates=[RATE])
    for role in ("manager", "one"):
        api(e, "post", URL, payload, role=role, expected=403)
    stored = api(e, "post", URL, payload)
    assert stored["revision"] == 1
    assert api(e, "get", SIM, role="manager")["catalog"] == stored
    api(e, "post", URL, payload, expected=409)
    assert api(e, "post", URL, dict(payload, revision=1)) == stored
    middle = dict(RATE, price="3", start="2026-02", end="2026-10")
    update = dict(revision=1, rates=[middle])
    api(e, "post", URL, update, expected=409)
    api(e, "post", URL, dict(update, rates=[middle, RATE], replace=True), expected=422)
    for data in [dict(price="0"), dict(price="1.00001"), dict(end="2025-12"), dict(currency="CAD")]:
        api(e, "post", URL, dict(revision=1, rates=[dict(RATE, **data)]), expected=422)
    saved = api(e, "post", URL, dict(update, replace=True))
    assert saved["rates"] == [dict(RATE, end="2026-01"), middle, dict(RATE, start="2026-11")]
    assert api(e, "post", URL, dict(revision=2, remove=[middle]))["rates"] == saved["rates"][::2]
    assert api(e, "get", SIM)["items"] == []
    with e["admin_engine"].connect() as conn:
        assert len(conn.execute(select(SimulationCatalog)).all()) == 3


def test_zip_bids_and_rates_are_separate(local_financial_environment):
    e = local_financial_environment
    template = download_template(e)

    def sheet(headers, rows):
        return base64.b64decode(excel(template, rows, headers=headers)["content_base64"])

    a = sheet(
        "Empresa Proveedor Concepto Operación Origen Destino Desde Hasta Moneda Unidad Tarifa".split(),
        [
            [
                "MXG",
                "Test Freight",
                "FREIGHT",
                "Air impo",
                "X",
                "Y",
                "2026-01",
                "2026-12",
                "USD",
                "KG",
                "2.005",
            ],
            ["MXG", "Test Freight", "FREIGHT", "AI", "X", "Y", "2026-01", "2026-12", "", "KG", ""],
            [
                "MXG",
                "Test Freight",
                "FREIGHT",
                "AI",
                "X",
                "Y",
                "2026-01",
                "2026-12",
                "EUR",
                "KG",
                "1",
            ],
        ],
    )
    b = sheet(
        [
            "Type",
            "I/E",
            "Origin",
            "Destination",
            "Precio por kg",
            "Forwarder",
            "Vigencia",
            "Precio por kg USD",
            "Forwarder",
            "Vigencia",
            "Lowest cost",
        ],
        [
            [
                "Test",
                "Air impo",
                "X",
                "Y",
                "1.1099999999999999",
                "Test Freight",
                "46387",
                "9",
                "Test Two",
                "",
                "1",
            ],
            ["Test", "Air impo", "X", "Y", "2", "Oct/2026", "", "", "", "", "1"],
        ],
    )
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as out:
        for name, value in [
            ("folder/test.xlsx", a),
            ("offers.xlsx", b),
            ("broken.xlsx", b"oops"),
            ("ignored.msg", b""),
        ]:
            out.writestr(name, value)

    def preview(file, role="finance"):
        return e["client"].post(
            "/api/v1/finance" + URL + "/preview",
            headers={**e["headers"](role), "Content-Type": "application/octet-stream"},
            content=file,
        )

    assert preview(a, "manager").status_code == 403
    assert preview(b"invalid").status_code == 422
    assert preview(a).json()["rates"][0]["price"] == "2.005"
    parsed = preview(buffer.getvalue()).json()
    assert parsed["books"] == 2 and parsed["invalid"] == 1
    assert parsed["skipped"] == ["broken.xlsx"] and parsed["ignored"] == 1
    assert len(parsed["rates"]) == 1 and len(parsed["offers"]) == 2
    assert [o["currency"] for o in parsed["offers"]] == ["", "USD"]
    assert parsed["offers"][0]["price"] == "1.11"
    assert api(e, "get", SIM)["catalog"]["revision"] == 0
    stored = api(e, "post", URL, dict(revision=0, offers=parsed["offers"] * 2))
    assert stored["rates"] == [] and stored["offers"] == parsed["offers"]
    assert read_rates(b)["rates"] == []


def test_upgrade_does_not_clear_pilot(local_financial_environment):
    e = local_financial_environment
    old = invoice(e, create_shipment(e))
    with e["admin_engine"].begin() as conn:
        conn.exec_driver_sql("DROP TABLE simulation_catalogs")
        conn.exec_driver_sql("UPDATE local_schema_version SET version = 9")
    initialize_local(e["admin_engine"], e["app"].state.session_factory)
    assert api(e, "get", SIM)["catalog"]["rates"] == []
    assert api(e, "get", "/invoices")["items"][0]["id"] == old["id"]
