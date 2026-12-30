"""Row insertions, moves and archival keep the operation identity intact."""

from uuid import UUID

from app.local_schema import LOCAL_SUPPLIER
from app.main import create_app
from app.models import Shipment
from tests.test_local import local_client
from tests.test_master_layouts import BASE, create, patch
from tests.test_master_layouts import local_master as local_master


def sheet(client, owner):
    response = client.get("/api/v1/masters/shipments", params={"sheet": True, "owner_id": owner})
    assert response.status_code == 200, response.text
    return response.json()["items"]


def action(
    client, owner, action, row, *, target=None, target_owner_id=None, count=1, snapshot=None
):
    current = sheet(client, owner)
    slots = []
    for record in current:
        while len(slots) < (record["sheet_position"] or 0) - 1:
            slots.append(None)
        slots.append(record["id"])
    return client.post(
        f"/api/v1/masters/{owner}/row-actions",
        json={
            "action": action,
            "row": row,
            "count": count,
            "target": target,
            "target_owner_id": target_owner_id,
            "snapshot": slots if snapshot is None else snapshot,
            "versions": {
                r["id"]: r["row_version"] for r in current if r["id"] in slots[row : row + count]
            },
        },
    )


def test_insert_gap_capture_move_and_restart(local_master):
    settings, _, client = local_master
    owner = client.get("/api/v1/masters/owners").json()[0]["id"]
    create(client, owner_id=owner, reference_raw="FILA-A")
    create(client, owner_id=owner, reference_raw="FILA-B")
    rows = sheet(client, owner)
    first, second = rows
    result = action(client, owner, "insert", 1)
    assert result.status_code == 200, result.text
    assert [r["sheet_position"] for r in result.json()] == [1, 3]
    assert len(sheet(client, owner)) == 2
    result = client.post(
        "/api/v1/shipments?append_to_sheet=true&sheet_position=2",
        json={**BASE, "owner_id": owner, "reference_raw": "GAP"},
    )
    assert result.status_code == 201, result.text
    gap = result.json()
    assert [r["id"] for r in sheet(client, owner)] == [first["id"], gap["id"], second["id"]]
    result = action(client, owner, "move", 2, target=0)
    assert result.status_code == 200, result.text
    assert [r["id"] for r in result.json()] == [second["id"], first["id"], gap["id"]]
    assert result.json()[0]["reference_raw"] == second["reference_raw"]
    assert result.json()[0]["master_data"]["sec"] == second["master_data"]["sec"]
    stale = action(
        client, owner, "move", 0, target=3, snapshot=[first["id"], gap["id"], second["id"]]
    )
    assert stale.status_code == 409
    with local_client(create_app(settings)) as restarted:
        assert [r["id"] for r in sheet(restarted, owner)] == [second["id"], first["id"], gap["id"]]


def test_delete_and_restore_sec_preserve_audit(local_master):
    _, app, client = local_master
    row = create(client, reference_raw="ROW-RESTORE")
    owner = row["owner_id"]
    row = patch(client, row, master_data={"sec": None, "owner": None})
    index = next(i for i, r in enumerate(sheet(client, owner)) if r["id"] == row["id"])
    restored = action(client, owner, "restore", index)
    assert restored.status_code == 200, restored.text
    row = next(r for r in restored.json() if r["id"] == row["id"])
    assert row["master_data"]["sec"] == "1"
    assert row["master_data"]["owner"]
    removed = action(client, owner, "delete", index)
    assert removed.status_code == 200, removed.text
    assert not sheet(client, owner)
    assert client.get("/api/v1/shipments/" + row["id"]).status_code == 404
    with app.state.session_factory() as session:
        archived = session.get(Shipment, UUID(row["id"]))
        assert archived.source_metadata["sheet_removed"]
        assert archived.reference_raw == "ROW-RESTORE"
    assert create(client)["master_data"]["sec"] == "2"


def test_financial_dependency_blocks_delete(local_master):
    _, app, client = local_master
    root = create(client)
    create(client, parent_shipment_id=root["id"])
    rows = sheet(client, root["owner_id"])
    pos = next(i for i, r in enumerate(rows) if r["id"] == root["id"])
    assert action(client, root["owner_id"], "delete", pos).status_code == 409
    assert len(sheet(client, root["owner_id"])) == 2


def test_transfer_keeps_reference_and_id(local_master):
    _, _, client = local_master
    owners = client.get("/api/v1/masters/owners").json()
    origin, target = owners[:2]
    row = create(client, owner_id=origin["id"], reference_raw="ROW-TRANSFER")
    create(client, owner_id=target["id"])
    result = action(client, origin["id"], "transfer", 0, target_owner_id=target["id"])
    assert result.status_code == 200, result.text
    assert not sheet(client, origin["id"])
    moved = sheet(client, target["id"])[-1]
    assert moved["id"] == row["id"]
    assert moved["reference_raw"] == row["reference_raw"]
    assert moved["master_data"]["sec"] == "2"
    assert moved["owner_id"] == target["id"]


def test_batch_patch_is_atomic_on_conflict(local_master):
    _, _, client = local_master
    a = create(client, origin="A")
    b = create(client, origin="B")
    request = {
        "items": [
            {"id": a["id"], "patch": {"expected_version": a["row_version"], "origin": "B"}},
            {"id": b["id"], "patch": {"expected_version": 999, "origin": "A"}},
        ]
    }
    response = client.post("/api/v1/masters/shipments/batch-patch", json=request)
    assert response.status_code == 409, response.text
    assert client.get("/api/v1/shipments/" + a["id"]).json()["origin"] == "A"
    request["items"][1]["patch"]["expected_version"] = b["row_version"]
    response = client.post("/api/v1/masters/shipments/batch-patch", json=request)
    assert response.status_code == 200, response.text
    assert client.get("/api/v1/shipments/" + a["id"]).json()["origin"] == "B"
    assert client.get("/api/v1/shipments/" + b["id"]).json()["origin"] == "A"


def test_provision_blocks_archival_and_transfer(local_master):
    _, _, client = local_master
    row = create(client)
    assert client.post("/api/v1/finance/periods?period_month=2026-10-01").status_code in (200, 201)
    response = client.post(
        "/api/v1/finance/provisions",
        json={
            "shipment_id": row["id"],
            "supplier_id": str(LOCAL_SUPPLIER),
            "charge_code": "FREIGHT",
            "provision_date": "2026-10-23",
            "amount": "25",
            "extra_charges": "0",
            "currency": "USD",
        },
    )
    assert response.status_code == 201, response.text
    assert action(client, row["owner_id"], "delete", 0).status_code == 409
    assert client.get("/api/v1/shipments/" + row["id"]).status_code == 200


def test_delete_filtered_rows_by_identity_is_atomic(local_master):
    _, _, client = local_master
    rows = [create(client, reference_raw=f"DELETE-TEST-{i}") for i in range(4)]
    owner = rows[0]["owner_id"]
    path = f"/api/v1/masters/{owner}/row-actions"
    selected = [rows[0], rows[2]]
    data = {
        "action": "delete",
        "row": 0,
        "snapshot": [],
        "selected_ids": [row["id"] for row in selected],
        "versions": {row["id"]: row["row_version"] for row in selected},
    }
    data["versions"][rows[2]["id"]] = 999
    assert client.post(path, json=data).status_code == 409
    assert len(sheet(client, owner)) == 4
    data["versions"][rows[2]["id"]] = rows[2]["row_version"]
    result = client.post(path, json=data)
    assert result.status_code == 200, result.text
    assert {row["id"] for row in result.json()} == {rows[1]["id"], rows[3]["id"]}
    assert [row["sheet_position"] for row in result.json()] == [1, 2]
    assert client.post(path, json=data).status_code == 409
    assert len(sheet(client, owner)) == 2
