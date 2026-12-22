from types import SimpleNamespace

import pytest

from app.master_formulas import configured_catalog
from app.master_layouts import merge_master_data, transferable_formula
from tests.test_local import local_financial_environment as local_financial_environment
from tests.test_master_import import book
from tests.test_master_layouts import create
from tests.test_master_layouts import local_master as local_master
from tests.test_master_sync import FILENAME, HEADER, WORKBOOK, confirm, row
from tests.test_sheet_rows import action, sheet


def test_formula_lookups_belong_to_the_confirmed_master(local_financial_environment, tmp_path):
    env = local_financial_environment
    owner = str(env["users"]["two"]["id"])
    source = book(
        {
            "Master template": {1: HEADER, 2: row(2, Z=("O2/20", "50"))},
            "BD": {
                1: {"R": "#", "S": "MXN-USD"},
                2: {"R": "7", "S": "20"},
                3: {"R": "8", "S": "0"},
                4: {"R": "7", "S": "21"},
            },
            "SC SAF S": {
                1: {"B": "CARRIER/BROKER", "C": "SEC. STATUS"},
                2: {"B": "Demo", "C": "OK"},
                3: {"B": "Other", "C": "#N/A"},
            },
        }
    )
    path = tmp_path / FILENAME
    path.write_bytes(source)
    expected = {"rates": {"7": "20"}, "security": {"DEMO": "OK"}}
    assert configured_catalog(path, "DENI") == expected
    assert configured_catalog(path, "ALEXA") == {}
    resp = env["client"].post(
        f"{WORKBOOK}/preview",
        params={"owner_id": owner, "filename": FILENAME},
        content=source,
        headers=env["headers"]("two"),
    )
    assert resp.status_code == 200, resp.text
    confirm(env, resp.json(), role="two")

    def sheet(user):
        return env["client"].get(
            "/api/v1/masters/shipments",
            params={"owner_id": owner, "sheet": True},
            headers=env["headers"](user),
        )

    data = sheet("two").json()
    assert data["formula_catalog"] == expected
    assert data["items"][0]["excel_formula_columns"] == ["Z"]
    assert sheet("one").status_code == 403


def test_only_the_selected_columns_can_store_formula_settings():
    for code, count in {"ANDREA": 4, "DENI": 4, "NAT": 3, "MAG": 3, "ALEXA": 1}.items():
        owner = SimpleNamespace(display_name=code)
        for index, key in enumerate(["fx_i", "fx_z", "fx_aa", "fx_ae", "fx_unknown"]):
            if index < count:
                data = merge_master_data(owner, {}, {key: "auto"})
                assert data[key] == "auto"
                assert merge_master_data(owner, data, {key: None}) == {}
            else:
                with pytest.raises(ValueError):
                    merge_master_data(owner, {}, {key: "auto"})
        with pytest.raises(ValueError):
            merge_master_data(owner, {}, {"fx_i": "=" + "0" * 256})


def test_transfer_preserves_common_user_formulas(local_master):
    _, _, client = local_master
    owners = {o["layout_code"]: o["id"] for o in client.get("/api/v1/masters/owners").json()}
    create(
        client,
        owner_id=owners["DENI"],
        reference_raw="FX-TRANSFER",
        master_data={"fx_i": "auto", "fx_z": "=O@/2", "amount": "20", "usd_standard_cost": "10"},
    )
    result = action(client, owners["DENI"], "transfer", 0, target_owner_id=owners["ALEXA"])
    assert result.status_code == 200, result.text
    data = sheet(client, owners["ALEXA"])[0]["master_data"]
    assert data["fx_i"] == "auto"
    assert data["fx_z"] == "=O@/2"
    assert data["usd_standard_cost"] == "10"


def test_regular_formulas_and_restricted_targets():
    for code in ("ANDREA", "DENI", "MAG", "NAT", "ALEXA"):
        owner = SimpleNamespace(display_name=code)
        for key in ("fx_o", "fx_k", "fx_q"):
            assert merge_master_data(owner, {}, {key: "=23+32"})[key] == "=23+32"
        for key in ("fx_b", "fx_d", "fx_p", "fx_u", "fx_v", "fx_w"):
            with pytest.raises(ValueError):
                merge_master_data(owner, {}, {key: "=1+2"})
    assert not transferable_formula("fx_z", "auto", "DENI", "ALEXA")
    assert not transferable_formula("fx_z", "=SUMA(O1:O2)", "DENI", "MAG")
    assert not transferable_formula("fx_ae", "=T@", "DENI", "MAG")
    assert transferable_formula("fx_k", "=23+32", "DENI", "MAG")
