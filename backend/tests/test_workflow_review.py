import json
from decimal import Decimal

import pytest
from pydantic import SecretStr, ValidationError

from app import foundry_review
from app.config import Settings
from tests.test_finance import api, invoice
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

pytest_plugins = ["tests.test_integration"]
BATCH = "/invoices/reconcile-batch"


@pytest.fixture(
    params=[
        "local_financial_environment",
        pytest.param("environment", marks=pytest.mark.integration),
    ],
    ids=["sqlite", "postgresql"],
)
def review_environment(request):
    return request.getfixturevalue(request.param)


def test_cell_history_filters_values_colors_and_enforces_ownership(review_environment):
    e = review_environment
    row = create_shipment(e, origin="Laredo", comments="Fuera de la respuesta")
    path = "/api/v1/shipments/" + row["id"]
    for version, changes in enumerate(
        [
            {"origin": "Monterrey", "master_data": {"week": "11"}},
            {"cell_fills": {"origin": "#00b0f0"}},
            {"origin": None, "master_data": {"week": "15"}},
            {"comments": "Cambio privado"},
        ],
        1,
    ):
        r = e["client"].patch(
            path, headers=e["headers"]("one"), json={"expected_version": version, **changes}
        )
        assert r.status_code == 200, r.text

    def history(field, role="one", status=200, **query):
        r = e["client"].get(
            path + "/cell-history", headers=e["headers"](role), params={"field": field, **query}
        )
        assert r.status_code == status, r.text
        assert "privado" not in r.text and "Fuera de la respuesta" not in r.text
        return r.json()

    history("origin", role="two", status=404)
    history("source_metadata", status=422)
    history("master.non_existent", status=422)
    top = history("origin", limit=2)
    assert top["has_more"]
    cleared, painted = top["items"]
    assert (cleared["before"], cleared["after"]) == ("Monterrey", "")
    assert painted["before_fill"] is None and painted["after_fill"] == "#00b0f0"
    assert painted["actor"] == "one" and painted["occurred_at"]
    older = history("origin", role="manager", limit=2, offset=2)
    assert not older["has_more"]
    assert older["items"][1]["created"]
    assert older["items"][0]["before"] == "Laredo"
    assert [x["after"] for x in history("master.week")["items"]][:2] == ["15", "11"]


def test_cell_font_color_is_independent_of_content_and_fill(review_environment):
    e = review_environment
    row = create_shipment(e, origin="Laredo")
    path = "/api/v1/shipments/" + row["id"]
    headers = e["headers"]("one")

    def paint(version, color, **extra):
        return e["client"].patch(
            path, headers=headers,
            json={"expected_version": version, "cell_font_colors": {"origin": color}, **extra},
        )

    assert paint(1, "red").status_code == 422
    first = paint(1, "#C00000", cell_fills={"origin": "#fff2b3"})
    assert first.status_code == 200, first.text
    assert first.json()["cell_font_colors"] == {"origin": "#c00000"}
    assert paint(2, None).status_code == 200
    saved = e["client"].get(path, headers=headers).json()
    assert saved["origin"] == "Laredo"
    assert saved["cell_font_colors"] == {}
    assert saved["cell_fills"] == {"origin": "#fff2b3"}
    history = e["client"].get(path + "/cell-history?field=origin", headers=headers).json()
    latest = history["items"][0]
    assert latest["before_font"] == "#c00000" and latest["after_font"] is None
    assert latest["before_fill"] == latest["after_fill"] == "#fff2b3"


def test_reference_index_ignores_date_alerts_and_preserves_date_cells(review_environment):
    e = review_environment
    row = create_shipment(e, ship_date="2026-10-20", delivery_date="2026-10-12")
    path = "/api/v1/masters/reference-entries"
    entry = e["client"].get(path, headers=e["headers"]("one")).json()[0]
    assert entry["id"] == row["id"]
    assert not entry["date_issues"]
    assert not e["client"].get(path, headers=e["headers"]("two")).json()
    record = e["client"].get("/api/v1/shipments/" + row["id"], headers=e["headers"]("one")).json()
    assert record["ship_date"] == "2026-10-20" and record["delivery_date"] == "2026-10-12"


def test_equal_splits_across_references_do_not_count_as_repeated(review_environment):
    e = review_environment
    ref, other = create_shipment(e), create_shipment(e)
    month = "2026-11-01"
    lines = [
        dict(reference=r["reference_raw"], charge_code="FREIGHT", net_amount="30")
        for r in (ref, other, ref)
    ]
    invoice(e, ref, month=month, number="MANY", issue_date="2026-11-05", lines=lines)
    selection = dict(from_month=month, to_month=month, period_month=month)
    preview = api(e, "post", BATCH + "/preview", selection)
    assert preview["foundry_available"] is False
    assert Decimal(preview["totals"]["USD"]["pending_after"]) == 90
    assert [line["flags"] for line in preview["rows"][0]["lines"]] == [
        ["provision", "repeated"],
        ["provision"],
        ["provision", "repeated"],
    ]
    assert not api(e, "get", f"/report?month={month}")["movements"]


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://a.openai.azure.com.evil.invalid",
        "http://test.openai.azure.com",
        "https://test.openai.azure.com?redirect=1",
        "https://test.openai.azure.com@localhost",
        "https://localhost",
    ],
)
def test_foundry_rejects_untrusted_endpoints(endpoint):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, foundry_endpoint=endpoint)


def test_foundry_aggregates_only_and_does_not_write(review_environment, monkeypatch):
    e = review_environment
    route = BATCH + "/explain"
    data = {"counts": {"provision": 2, "fx": 1}}
    api(e, "post", route, data, role="one", expected=403)
    api(e, "post", route, data, expected=503)
    cfg = e["app"].state.settings
    cfg.foundry_endpoint = "https://example.services.ai.azure.com/openai/v1/"
    cfg.foundry_deployment = "review-deployment"
    cfg.foundry_api_key = SecretStr("testing-key")
    for invalid in [
        dict(data, folio="ABC"),
        {"counts": {"folio": 1}},
        {"counts": {"fx": 0}},
        {"counts": {"fx": "factura"}},
        {"counts": {"balance": True}},
    ]:
        api(e, "post", route, invalid, expected=422)

    class FakeFoundry:
        status = 200

        def __init__(self, host, timeout):
            assert host == "example.services.ai.azure.com" and 0 < timeout <= 15

        def request(self, method, path, body, headers):
            assert method == "POST" and path == "/openai/v1/chat/completions"
            assert headers["api-key"] == "testing-key"
            payload = json.loads(body)
            assert payload["model"] == "review-deployment"
            assert json.loads(payload["messages"][1]["content"]) == data

        def getresponse(self):
            return self

        def read(self, size):
            return b'{"choices":[{"finish_reason":"stop","message":{"content":"Verifica el periodo"}}]}'

        def close(self):
            pass

    monkeypatch.setattr(foundry_review, "HTTPSConnection", FakeFoundry)
    assert api(e, "post", route, data) == {"summary": "Verifica el periodo"}
    FakeFoundry.status = 429
    api(e, "post", route, data, expected=502)
    assert not api(e, "get", "/report?month=2026-10-01")["movements"]
