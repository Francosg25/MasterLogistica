from datetime import date
from types import SimpleNamespace as Row

from sqlalchemy import event

from app.provision_simulator import simulate
from tests.test_finance import api, invoice, provision
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment  # noqa: F401

MONTH = date(2026, 8, 1)


def record(i, ref=None, company="A"):
    return Row(
        id=i,
        company=company,
        ship_date=date(2026, 7 if i < 4 else 8, 1),
        reference=ref or f"S-{i}",
        carrier="Carrier",
        operation="LI",
        owner="Test",
        origin="X",
        destination="Y",
        weight=None,
    )


def bill(i, code, period=7, provider="Test", number="1"):
    return Row(
        id=i,
        concept=code,
        period=date(2026, period, 1),
        number=number,
        supplier=provider,
        supplier_id=provider,
        company="A",
    )


def test_separate_charges_dedup_and_no_future_data():
    ss = [record(i) for i in range(1, 5)]
    inv = [bill(i, c) for i in range(1, 4) for c in ("FREIGHT", "BROKER")]
    inv.extend(
        [
            bill(1, "FREIGHT", number="2"),
            bill(4, "FREIGHT", 8),
            bill(4, "FREIGHT", 8, number="2"),
            bill(4, "BROKER", 9),
            bill(4, "STORAGE", 10),
        ]
    )
    row = simulate(MONTH, ss, inv, [])[0]
    assert row["sample"] == 3 and row["route_match"]
    assert [(c["concept"], c["matches"], c["invoices"], c["later"]) for c in row["charges"]] == [
        ("BROKER", 3, [], ["1"]),
        ("FREIGHT", 3, ["1", "2"], []),
    ]
    assert row["missed"][0]["concept"] == "STORAGE"
    assert simulate(MONTH, ss, inv, [], [("A", "S-4")])[0]["issue"]
    ss[3].company = "B"
    assert simulate(MONTH, ss, inv, [])[0]["charges"] == []


def test_separate_movement_and_provider_and_duplicate_review():
    ss = [record(i) for i in range(1, 5)]
    inv = [bill(i, "BROKER") for i in range(1, 4)] + [bill(4, "BROKER", 8, "Different")]
    assert len(simulate(MONTH, ss, inv, [])[0]["charges"]) == 2
    ss[3].reference = "S-4.1"
    assert simulate(MONTH, ss, inv, [])[0]["sample"] == 0
    assert all(r["issue"] for r in simulate(MONTH, ss + [record(5, "S-4.1")], inv, []))


def test_simulation_real_sql_read_only(local_financial_environment):  # noqa: F811
    e = local_financial_environment
    s = create_shipment(e, ship_date="2026-10-02", carrier_broker_id=str(e["supplier_id"]))
    create_shipment(e, ship_date="2026-11-02")
    provision(e, s)
    invoice(e, s, number="SIM-01")
    url = "/provisions/simulation?month=2026-10-01"
    writes = []

    def capture(conn, cursor, sql, *args):
        if sql.strip().upper().startswith(("UPDATE", "INSERT", "DELETE", "CREATE", "ALTER")):
            writes.append(sql)

    event.listen(e["admin_engine"], "before_cursor_execute", capture)
    try:
        api(e, "get", url, role="one", expected=403)
        api(e, "get", url.replace("-01", "-02"), expected=422)
        data = api(e, "get", url)
        assert api(e, "get", url, role="manager") == data
        assert not writes
    finally:
        event.remove(e["admin_engine"], "before_cursor_execute", capture)
    assert len(data["items"]) == 1
    row = data["items"][0]
    assert row["reference"] == s["reference_raw"] and row["carrier"] == "Example Test Carrier"
    assert len(row["charges"]) == 1
    assert row["charges"][0]["invoices"] == ["SIM-01"]
    assert row["charges"][0]["registered"][0]["currency"] == "USD"
