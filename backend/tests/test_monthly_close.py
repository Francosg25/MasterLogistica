from decimal import Decimal
from uuid import UUID

import pytest

from app.close_allocation import distribute, validate_weights
from app.models import Shipment
from app.xlsx import open_workbook
from tests.test_finance import api, balances, invoice
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

D = Decimal
MONTH = "2026-10-01"
WEIGHTS = {"I": {"M01": "0.6", "M19": "0.4"}, "O": {"M01": "0", "M19": "1"}}
PATH = "/monthly-close/"


def shipment(e, owner="one", **changes):
    row = create_shipment(e, owner)
    with e["app"].state.session_factory() as session, session.begin():
        s = session.get(Shipment, UUID(row["id"]))
        from datetime import date

        s.ship_date = date(2026, 10, 13)
        s.carrier_broker_id = e["supplier_id"]
        s.master_data = {"currency": "USD", "amount": "1,000.00"}
        for name, v in changes.items():
            setattr(s, name, v)
    return row


def preview(e, data, **options):
    return api(e, "post", PATH + "preview", data, **options)


def test_monthly_close_reconciles_and_rolls_forward(local_financial_environment):
    e = local_financial_environment
    s = shipment(e, business_unit="M00")
    invoice(
        e,
        s,
        lines=[
            dict(
                reference=s["reference_raw"],
                charge_code="FREIGHT",
                net_amount="345.12",
                tax_amount="0",
            )
        ],
    )
    data = dict(month=MONTH, weights=WEIGHTS, edits={s["id"]: dict(account="00123")})
    preview(e, data, role="one", expected=403)
    p = preview(e, data)
    assert p["ready"] == 1 and D(p["added"]) == D("654.88")
    assert p["groups"][0]["flow"] == "I"
    assert not balances(e)["items"]
    confirm = dict(**data, token=p["token"])
    resp = e["client"].post(
        "/api/v1/finance/monthly-close/export", headers=e["headers"]("finance"), json=confirm
    )
    assert resp.status_code == 200
    with open_workbook(resp.content) as book:
        assert list(book.sheets) == ["Resumen", "Abiertas", "Distribución", "Control"]
        row = list(book.rows("Abiertas"))[1][1]
        assert row["G"] == "00123" and D(row["O"]) == D("654.88")
    api(e, "post", PATH + "confirm", confirm, role="manager", expected=403)
    api(e, "post", PATH + "confirm", confirm, expected=201)
    api(e, "post", PATH + "confirm", confirm, expected=409)
    assert D(balances(e)["items"][0]["closing_amount"]) == D("654.88")
    for month in [MONTH, "2026-11-01"]:
        saved = preview(e, dict(month=month))
        assert D(saved["total"]) == D("654.88") and saved["ready"] == 0 and len(saved["rows"]) == 1
        assert saved["rows"][0]["unit"] == p["rows"][0]["unit"] != "M00"
        assert saved["rows"][0]["original"] == "M00"


def test_delivery_fx_review_and_stale(local_financial_environment):
    from datetime import date

    e = local_financial_environment
    s = shipment(
        e,
        "two",
        operation_code="SI",
        delivery_date=date(2026, 11, 3),
        master_data={"currency": "MXN", "amount": "800"},
    )
    assert not preview(e, dict(month=MONTH))["rows"]
    nov = dict(month="2026-11-01", edits={s["id"]: dict(concept="BROKER", account="001")})
    assert preview(e, nov)["review"] == 1
    nov["fx"] = "20"
    p = preview(e, nov)
    assert D(p["added"]) == 40 and p["rows"][0]["source"] == "Entrega"
    api(e, "post", PATH + "confirm", dict(nov, fx="21", token=p["token"]), expected=409)
    assert not balances(e, "2026-11-01")["items"]
    assert (
        preview(e, dict(nov, edits={s["id"]: dict(exclude=True, note="Proyecto de inversión")}))[
            "rows"
        ][0]["state"]
        == "excluded"
    )


def test_weights_conserve_by_account():
    weights = {f: {k: D(v) for k, v in units.items()} for f, units in WEIGHTS.items()}
    validate_weights(weights)
    with pytest.raises(ValueError):
        validate_weights(dict(weights, I={"M01": D("0.1"), "M19": D("0.1")}))
    rows = [
        dict(
            state="ready", original="M00", key=str(j), balance=D(a), account=acc, company=c, flow=f
        )
        for j, (a, acc, c, f) in enumerate(
            [
                (60, "1", "A", "I"),
                (40, "1", "A", "I"),
                (31, "1", "B", "I"),
                (17, "2", "A", "I"),
                (74, "2", "A", "O"),
            ]
        )
    ]
    groups = distribute(rows, weights)
    assert len(groups) == 4
    assert [rows[i]["unit"] for i in (0, 1, 4)] == ["M01", "M19", "M19"]
    for g in groups:
        assert sum(u["actual"] for u in g["units"]) == g["total"]


def test_closed_or_cancelled_never_reappear(local_financial_environment):
    from tests.test_finance import provision
    from tests.test_provision_cancellation import cancel

    e = local_financial_environment
    s = shipment(e)
    cancel(e, provision(e, s, "200"))
    data = dict(month=MONTH, edits={s["id"]: dict(concept="FREIGHT", account="0002")})
    assert not preview(e, data)["rows"]


def test_working_line_and_original_bu(local_financial_environment):
    e = local_financial_environment
    s = shipment(e, carrier_broker_id=None, carrier_broker_name="Short name", business_unit="M00")
    data = dict(
        month=MONTH,
        weights=WEIGHTS,
        working=[
            dict(
                row=5,
                reference=s["reference_raw"],
                company="JE_MX",
                supplier="Example Test Carrier",
                unit="M00",
                amount="500",
                account="0123",
            )
        ],
        edits={s["id"]: dict(concept="BROKER")},
    )
    p = preview(e, data)
    assert p["ready"] == 0 and p["review"] == 1 and p["unused"] == 0
    data["edits"][s["id"]]["note"] = "Ajuste de prueba"
    p = preview(e, data)
    assert p["ready"] == 1 and D(p["added"]) == 500 and p["rows"][0]["account"] == "0123"
    api(e, "post", PATH + "confirm", dict(data, token=p["token"]), expected=201)
    after = preview(e, dict(month=MONTH))
    assert after["rows"][0]["original"] == "M00"
    assert after["groups"][0]["batch"] == p["token"]
    assert after["groups"][0]["units"] == p["groups"][0]["units"]


def test_read_percentage_workbook_and_month(local_financial_environment):
    from io import BytesIO
    from zipfile import ZipFile

    from app.close_report import workbook

    raw = workbook(
        dict(
            rows=[], groups=[], month=MONTH, total="0", added="0", carried="0", review=0, missing=0
        )
    )
    out = BytesIO()
    with ZipFile(BytesIO(raw)) as src, ZipFile(out, "w") as z:
        for path in src.namelist():
            content = src.read(path)
            if path == "xl/workbook.xml":
                content = content.replace(b"Resumen", b"OCTUBRE ")
            if path == "xl/worksheets/sheet1.xml":
                content = b"""<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
                <sheetData><row r="1"><c r="D1"><v>1</v></c></row>
                <row r="2"><c r="B2"><v>M00</v></c><c r="D2"><v>M01</v></c></row>
                <row r="8"><c r="D8"><v>1</v></c></row></sheetData></worksheet>"""
            z.writestr(path, content)
    e = local_financial_environment
    for month, expected in [(MONTH, 200), ("2026-09-01", 422)]:
        response = e["client"].post(
            "/api/v1/finance/monthly-close/read?kind=weights&month=" + month,
            headers={**e["headers"]("finance"), "Content-Type": "application/octet-stream"},
            content=out.getvalue(),
        )
        assert response.status_code == expected, response.text
        if expected == 200:
            assert response.json() == {"I": {"M01": "1"}, "O": {"M01": "1"}}


def test_working_shared_units_extras_missing_links(local_financial_environment):
    e = local_financial_environment
    s = shipment(
        e,
        business_unit="M19 / M01",
        master_data={"currency": "USD", "amount": "100", "extra_charges": "20"},
    )
    line = dict(
        row=5,
        reference=s["reference_raw"],
        company="JE_MX",
        supplier="Example Test Carrier",
        unit="M00",
        amount="120",
        account="0123",
    )
    data = dict(
        month=MONTH,
        weights=WEIGHTS,
        working=[line, dict(line, row=6, reference="UNLINKED")],
        edits={s["id"]: dict(concept="FREIGHT")},
    )
    p = preview(e, data)
    assert p["ready"] == 1 and p["unused"] == 1 and D(p["added"]) == 120
    assert p["rows"][0]["master_unit"] == "M19 / M01" and p["rows"][0]["unit"] != "M00"
    assert p["rows"][1]["unlinked"] and p["rows"][1]["state"] == "review"
    assert p["groups"][0]["count"] == 1
