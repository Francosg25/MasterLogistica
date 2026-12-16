from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app import master_sync, master_uploads
from app.models import MasterPendingWorkbook, ReconciliationLog, ShipmentIdentifier
from tests.test_local import local_financial_environment as local_financial_environment
from tests.test_master_import import book, get

WORKBOOK = "/api/v1/masters/import/workbook"
SHIPMENTS = "/api/v1/shipments"
REFERENCE = "RM2-0042AI26-M23-MAT"
HEADER = {
    "B": "SEC",
    "D": "Referencia",
    "F": "Empresa",
    "G": "NP",
    "H": "Observaciones",
    "J": "Dato extra",
    "Z": "USD Standard Cost",
}
FILENAME = "Master anual.xlsx"


def row(sec, number=42, **values):
    return {
        "B": str(sec),
        "D": REFERENCE.replace("0042", f"{number:04}"),
        "F": "MXG",
        **values,
    }


def preview(env, rows, *, filename=FILENAME, role="one", status=200, sheet=None):
    params = {"owner_id": str(env["users"]["one"]["id"]), "filename": filename}
    if sheet:
        params["sheet"] = sheet
    response = env["client"].post(
        f"{WORKBOOK}/preview",
        params=params,
        content=book({"Master template": {1: HEADER, **rows}}),
        headers=env["headers"](role),
    )
    assert response.status_code == status, response.text
    return response.json()


def confirm(env, review, *, role="one", status=201):
    response = env["client"].post(
        f"{WORKBOOK}/confirm",
        json={"review_token": review["review_token"]},
        headers=env["headers"](role),
    )
    assert response.status_code == status, response.text
    return response.json()


def patch(env, shipment, **values):
    response = env["client"].patch(
        f"{SHIPMENTS}/{shipment['id']}",
        json={"expected_version": shipment["row_version"], **values},
        headers=env["headers"]("one"),
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_reupload_updates_original_records_with_reordered_rows(local_financial_environment):
    env = local_financial_environment
    old = {
        2: row(101, G="NP-A"),
        3: row(102, G="NP-B", H="Conservar observación", J="Anterior"),
        4: row(103, 43, G="NP-C"),
        5: row(104, 44, G="NP-D"),
    }
    first = preview(env, old)
    assert first["counts"] == {"NEW": 4, "UPDATE": 0, "UNCHANGED": 0, "REVIEW": 0}
    assert get(env, SHIPMENTS)["total"] == 0
    assert confirm(env, first)["imported"] == 4
    by_part = {s["master_data"]["part_number"]: s for s in get(env, SHIPMENTS)["items"]}
    untouched = patch(env, by_part["NP-A"], master_data={"part_number": "Edición desde la web"})
    renamed = by_part["NP-C"]
    doc = env["client"].post(
        f"{SHIPMENTS}/{renamed['id']}/identifiers",
        headers=env["headers"]("one"),
        json={"kind": "AWB", "raw_value": "AWB-PRUEBA"},
    )
    assert doc.status_code == 201, doc.text

    latest = {
        2: row(102, G="NP-B actualizado", H="", J="Ahora"),
        6: row(103, 93, G="NP-C"),
        8: row(101, G="NP-A"),
        1_048_570: row(105, 45, G="NP-E"),
    }
    review = preview(env, latest)
    assert review["counts"] == {"NEW": 1, "UPDATE": 2, "UNCHANGED": 1, "REVIEW": 0}
    assert get(env, f"{SHIPMENTS}/{renamed['id']}")["reference_raw"] == row(103, 43)["D"]
    rename = next(item for item in review["rows"] if item["sec"] == 103)
    assert rename["changes"] == [
        {"field": "Referencia", "before": row(103, 43)["D"], "after": row(103, 93)["D"]},
    ]
    result = confirm(env, review)
    assert result == {
        "imported": 1,
        "updated": 2,
        "unchanged": 1,
        "pending": 0,
        "excel_rows": 4,
        "saved_with_issues": 0,
        "needs_action": 0,
        "ignored_template": 0,
        "skipped": 0,
        "sheet": "Master template",
    }
    updated = get(env, f"{SHIPMENTS}/{by_part['NP-B']['id']}")
    assert updated["master_data"]["part_number"] == "NP-B actualizado"
    assert updated["comments"] == "Conservar observación"
    assert updated["row_version"] == by_part["NP-B"]["row_version"] + 1
    source = get(env, f"{SHIPMENTS}/{updated['id']}/excel-source")
    assert {"column": "J", "header": "Dato extra", "value": "Ahora", "formula": False} in source[
        "cells"
    ]
    reordered = get(env, f"{SHIPMENTS}/{untouched['id']}")
    assert reordered["excel_cells"] == untouched["excel_cells"]
    assert "master.part_number" not in reordered["excel_cells"]
    assert reordered["master_data"]["part_number"] == "Edición desde la web"
    assert get(env, f"{SHIPMENTS}/{untouched['id']}/excel-source")["row"] == 8
    assert get(env, f"{SHIPMENTS}/{by_part['NP-D']['id']}") == by_part["NP-D"]
    after = get(env, f"{SHIPMENTS}/{renamed['id']}")
    assert after["reference_raw"] == row(103, 93)["D"]
    assert after["reference_sequence"] == renamed["reference_sequence"]
    assert get(env, f"{SHIPMENTS}/{renamed['id']}/identifiers")[0]["raw_value"] == "AWB-PRUEBA"
    with env["app"].state.session_factory() as session:
        previous_names = set(
            session.scalars(
                select(ShipmentIdentifier.raw_value).where(
                    ShipmentIdentifier.shipment_id == UUID(renamed["id"]),
                    ShipmentIdentifier.kind == "REFERENCE",
                )
            )
        )
        assert previous_names == {row(103, 43)["D"], row(103, 93)["D"]}
        log = session.scalar(
            select(ReconciliationLog).where(
                ReconciliationLog.shipment_id == UUID(renamed["id"]),
                ReconciliationLog.event_type == "SHIPMENT_UPDATED",
            )
        )
        assert log.before_values["reference_raw"] == row(103, 43)["D"]
        assert log.after_values["reference_raw"] == row(103, 93)["D"]

    repeated = preview(env, latest)
    assert repeated["counts"] == {"NEW": 0, "UPDATE": 0, "UNCHANGED": 4, "REVIEW": 0}
    assert repeated["review_token"] is None
    assert get(env, SHIPMENTS)["total"] == 5


def test_complete_workbook_preserves_excel_sec_hidden_rows_and_conflicts(
    local_financial_environment,
):
    env = local_financial_environment
    owner_id = str(env["users"]["one"]["id"])
    header = {**HEADER, "I": "Fecha de embarque"}
    source = book(
        {
            "Master template": {
                1: header,
                2: row(2, 43, I=("45000", "45000")),
                3: row("004", 44),
                5: row(8, G="Referencia duplicada"),
                6: row(8, G="Otra fila con el mismo SEC"),
                9: {"AA": "  Nota sin referencia ni encabezado  "},
            }
        },
        hidden_rows={3},
    )

    def analyze(content=source):
        response = env["client"].post(
            f"{WORKBOOK}/preview",
            params={"owner_id": owner_id, "filename": FILENAME},
            content=content,
            headers=env["headers"]("one"),
        )
        assert response.status_code == 200, response.text
        return response.json()

    def selections():
        return get(env, "/api/v1/masters/shipments", owner_id=owner_id, sheet=True)

    initial = book({"Master template": {1: header, 2: row(2, 43, I=("45000", "45000"))}})
    confirm(env, analyze(initial))
    [first] = selections()["items"]
    with env["app"].state.session_factory() as session, session.begin():
        stored = session.scalar(select(MasterPendingWorkbook))
        stored.row_count = 4
    assert selections()["pending_review"] == 4
    result = confirm(env, analyze())
    assert (result["imported"], result["pending"], result["excel_rows"]) == (4, 0, 5)

    sheet = selections()
    assert sheet["total"] == 5 and sheet["pending_review"] == 0
    assert sheet["items"][0]["id"] == first["id"]
    assert [item["excel_cells"]["master.sec"] for item in sheet["items"]] == [
        "2",
        "004",
        "8",
        "8",
        None,
    ]
    for item in sheet["items"][2:4]:
        assert item["reference_raw"] == REFERENCE
        assert get(env, f"{SHIPMENTS}/{item['id']}/identifiers")[0]["raw_value"] == REFERENCE
    assert sheet["items"][-1]["reference_raw"] is None
    descending = get(
        env,
        "/api/v1/masters/shipments",
        owner_id=owner_id,
        sheet=True,
        sort_by="master.sec",
        sort_direction="desc",
    )
    assert [item["excel_cells"]["master.sec"] for item in descending["items"]] == [
        "8",
        "8",
        "004",
        "2",
        None,
    ]
    [entry] = sheet["excel_sheets"]
    path = f"{WORKBOOK}/sheets/{entry['source_key']}"
    data = get(env, path, owner_id=owner_id)
    entries = data["rows"]
    assert [(r["row"], r["values"].get("B"), r["hidden"]) for r in entries] == [
        (2, "2", False),
        (3, "004", True),
        (5, "8", False),
        (6, "8", False),
        (9, None, False),
    ]
    assert entries[0]["values"]["I"] == "45000"
    assert entries[0]["display_dates"]["I"] == "2023-03-15"
    assert entries[-1]["values"]["AA"] == "  Nota sin referencia ni encabezado  "
    assert entries[2]["values"]["D"] == entries[3]["values"]["D"] == REFERENCE
    assert all(r["review_state"] is None for r in entries)
    assert get(env, f"{WORKBOOK}/pending", owner_id=owner_id) == []
    forbidden = env["client"].get(
        path, params={"owner_id": owner_id}, headers=env["headers"]("two")
    )
    assert forbidden.status_code == 403
    assert analyze()["review_token"] is None

    # A pilot synced before the complete worksheet feature has only the pending rows.
    with env["app"].state.session_factory() as session, session.begin():
        stored = session.scalar(select(MasterPendingWorkbook))
        stored.snapshot = {
            **{key: stored.snapshot[key] for key in ("filename", "sheet", "date1904", "headers")},
            "rows": entries[2:],
        }
    assert not selections()["excel_sheets"]
    upgrade = analyze()
    assert upgrade["review_token"]
    result = confirm(env, upgrade)
    assert (result["imported"], result["updated"], result["excel_rows"]) == (0, 0, 5)
    assert get(env, path, owner_id=owner_id) == data

    duplicates = book(
        {
            "Master template": {
                1: header,
                5: row(8, G="Otra fila con el mismo SEC"),
                6: row(8, G="Referencia duplicada"),
            }
        }
    )
    assert confirm(env, analyze(duplicates))["imported"] == 0
    assert [item["id"] for item in selections()["items"][2:4]] == [
        sheet["items"][3]["id"],
        sheet["items"][2]["id"],
    ]


def test_associated_workbook_reuses_review_and_confirm(
    local_financial_environment, tmp_path, monkeypatch
):
    env = local_financial_environment
    filename = "Master ALEXA.xlsx"
    source = tmp_path / "Carpeta compartida" / filename
    source.parent.mkdir()
    env["app"].state.settings.master_excel_sources = {"ALEXA": source}
    assert get(env, "/api/v1/masters/owners")[0]["source_workbook"] == filename
    assert all(
        "source_workbook" not in owner for owner in get(env, "/api/v1/masters/owners", "manager")
    )
    confirm(env, preview(env, {2: row(121, G="Inicial")}, filename=filename))
    initial = get(env, SHIPMENTS)["items"][0]
    fills = {"reference_raw": "#fff2b3", "master.part_number": "#cce5fc"}
    painted = patch(env, initial, cell_fills=fills)
    assert painted["cell_fills"] == fills
    body = {"owner_id": str(env["users"]["one"]["id"])}
    reads = []
    read_workbook = master_sync.read_workbook

    def count_read(path, options, code):
        reads.append((options.sheet, code))
        return read_workbook(path, options, code)

    monkeypatch.setattr(master_sync, "read_workbook", count_read)

    def connected(*, role="one", status=200, **options):
        response = env["client"].post(
            f"{WORKBOOK}/source-preview", json={**body, **options}, headers=env["headers"](role)
        )
        assert response.status_code == status, response.text
        return response.json()

    assert "No se encontró" in connected(status=422)["detail"]
    contents = book(
        {
            "Master template": {
                1: HEADER,
                2: row(121, G="Actualizado"),
                3: row(122, 58, G="Nuevo"),
                4: row(123, 59, F="", G="Falta empresa"),
            }
        }
    )
    source.write_bytes(contents)
    connected(role="two", status=403)
    connected(role="manager", status=403)
    connected(path=str(tmp_path / "Otro.xlsx"), status=422)
    review = connected()
    assert review["counts"] == {"NEW": 2, "UPDATE": 1, "UNCHANGED": 0, "REVIEW": 0}
    assert get(env, SHIPMENTS)["total"] == 1
    result = confirm(env, review)
    assert (result["imported"], result["updated"], result["pending"], result["skipped"]) == (
        2,
        1,
        0,
        0,
    )
    saved = get(env, "/api/v1/masters/shipments", sheet="true", **body)
    assert saved["items"][-1]["excel_cells"]["company_code"] in (None, "")
    assert saved["items"][-1]["excel_cells"]["master.part_number"] == "Falta empresa"
    updated = get(env, f"{SHIPMENTS}/{initial['id']}")
    assert updated["master_data"]["part_number"] == "Actualizado"
    assert updated["cell_fills"] == fills
    cleared = patch(env, updated, cell_fills={"reference_raw": None})
    assert cleared["cell_fills"] == {"master.part_number": "#cce5fc"}
    assert get(env, SHIPMENTS)["total"] == 3
    assert source.read_bytes() == contents
    repeated = connected()
    assert repeated["counts"] == {"NEW": 0, "UPDATE": 0, "UNCHANGED": 3, "REVIEW": 0}
    assert repeated["review_token"] is None
    assert reads == [(None, "ALEXA")]

    connected(sheet="Master template")
    assert reads[-1] == ("Master template", "ALEXA") and len(reads) == 2
    source.write_bytes(book({"Master template": {1: HEADER, 2: row(121, G="Guardado otra vez")}}))
    changed = connected()
    assert changed["counts"]["UPDATE"] == 1
    assert reads[-1] == (None, "ALEXA") and len(reads) == 3


@pytest.mark.parametrize(
    ("code", "columns", "values"),
    [
        ("MAG", {"U": "Empresa", "W": "Tipo de operación"}, {"U": "MXG", "W": "LAND IMPO"}),
        ("ALEXA", {"Q": "Extra charges"}, {"Q": "0"}),
        ("NAT", {"P": "Moneda"}, {"P": "USD"}),
    ],
)
def test_read_workbook_discards_only_empty_template_defaults(tmp_path, code, columns, values):
    rows = {
        1: {"B": "SEC", "D": "Referencia", "J": "Dato extra", **columns},
        2: {"B": "42", **values},
        3: {"B": "43", **values, "J": "Dato original sin referencia"},
        4: {"B": "44", **values, "D": "#REF!"},
        5: {"B": "45", **values, "J": ("NA()", "#N/A")},
        1_048_574: {"B": "46", **values},
        1_048_576: {"B": "47", **values, "D": REFERENCE},
    }
    path = tmp_path / "Master.xlsx"
    path.write_bytes(book({"Master template": rows, "Otra hoja": rows}))
    result = master_sync.read_workbook(path, SimpleNamespace(sheet=None), code)
    assert result.template_rows == 3
    assert [r.number for r in result.rows] == [3, 4, 1_048_576]
    assert result.rows[0].cells["J"] == "Dato original sin referencia"
    assert result.rows[1].normalized == ""
    assert result.rows[-1].reference == REFERENCE
    alternative = master_sync.read_workbook(path, SimpleNamespace(sheet="Otra hoja"), code)
    assert alternative.template_rows == 0
    assert len(alternative.rows) == 6


def test_large_associated_workbook_saves_every_row_beyond_ten_thousand(
    local_financial_environment, tmp_path
):
    env = local_financial_environment
    source = tmp_path / "Master ALEXA.xlsx"
    env["app"].state.settings.master_excel_sources = {"ALEXA": source}
    total = 10_025
    rows = {number + 1: row(number, number, G=f"NP-{number}") for number in range(1, total + 1)}
    rows[total + 1]["Z"] = ("NA()", "#N/A")
    rows[total + 2] = {"B": str(total + 1), "G": "Fila que necesita referencia"}
    rows[total + 3] = {"B": str(total + 2), "Z": ("NA()", "#N/A")}
    source.write_bytes(book({"Master template": {1: HEADER, **rows}}))
    owner = {"owner_id": str(env["users"]["one"]["id"])}

    def source_preview():
        response = env["client"].post(
            f"{WORKBOOK}/source-preview",
            params={"include_rows": "false"},
            json=owner,
            headers=env["headers"]("one"),
        )
        assert response.status_code == 200, response.text
        return response.json()

    review = source_preview()
    assert review["rows"] == []
    assert review["counts"] == {"NEW": total + 1, "UPDATE": 0, "UNCHANGED": 0, "REVIEW": 0}
    result = confirm(env, review)
    assert (result["imported"], result["updated"], result["pending"]) == (total + 1, 0, 0)
    assert get(env, SHIPMENTS)["total"] == total + 1
    assert get(env, f"{WORKBOOK}/pending", **owner) == []
    assert source_preview()["review_token"] is None


def test_customs_appointments_keep_excel_dates_and_literal_notes(local_financial_environment):
    env = local_financial_environment
    owner_id = str(env["users"]["two"]["id"])
    header = {**HEADER, "AM": "Cita Despacho"}

    def load(rows):
        response = env["client"].post(
            f"{WORKBOOK}/preview",
            params={"owner_id": owner_id, "filename": FILENAME},
            content=book({"Master template": {1: header, **rows}}),
            headers=env["headers"]("two"),
        )
        assert response.status_code == 200, response.text
        return confirm(env, response.json(), role="two")

    load({2: row(101, AM="Pendiente")})
    load(
        {
            2: row(101, AM="45862"),
            3: row(102, 43, AM="45862.5"),
            4: row(103, 44, AM="5"),
            5: row(104, 45, AM="Pendiente"),
        }
    )
    operations = get(env, "/api/v1/masters/shipments", role="two", owner_id=owner_id, sheet=True)
    assert operations["total"] == 4
    assert [item["excel_cells"]["master.customs_appointment"] for item in operations["items"]] == [
        "2025-07-24",
        "2025-07-24 12:00:00",
        "5",
        "Pendiente",
    ]
    [source] = operations["excel_sheets"]
    sheet = get(env, f"{WORKBOOK}/sheets/{source['source_key']}", role="two", owner_id=owner_id)
    assert [item["values"]["AM"] for item in sheet["rows"]] == [
        "45862",
        "45862.5",
        "5",
        "Pendiente",
    ]
    assert "AM" in sheet["date_columns"]
    assert [item.get("display_dates", {}).get("AM") for item in sheet["rows"]] == [
        "2025-07-24",
        "2025-07-24 12:00:00",
        None,
        None,
    ]


def test_excel_errors_and_missing_references_are_saved_in_operations(local_financial_environment):
    env = local_financial_environment
    owner = {"owner_id": str(env["users"]["one"]["id"])}
    confirm(env, preview(env, {2: row(101, G="Inicial", Z="100")}))
    original = get(env, SHIPMENTS)["items"][0]
    invalid = {
        2: row(101, G="Actualizado", Z=("NA()", "#N/A")),
        3: row(102, 43, G="  Nuevo  ", Z="#VALUE!"),
        4: {"B": "103", "F": "MXG", "G": "Sin referencia", "J": "Dato sin mapear"},
        5: {"B": "104"},
    }
    review = preview(env, invalid)
    assert review["counts"] == {"NEW": 2, "UPDATE": 1, "UNCHANGED": 0, "REVIEW": 0}
    result = confirm(env, review)
    assert (result["imported"], result["updated"], result["pending"]) == (2, 1, 0)
    sheet = get(env, "/api/v1/masters/shipments", sheet="true", **owner)
    assert (sheet["total"], sheet["pending_review"]) == (3, 0)
    updated = get(env, f"{SHIPMENTS}/{original['id']}")
    assert updated["master_data"]["part_number"] == "Actualizado"
    assert updated["master_data"]["usd_standard_cost"] == "100"
    assert updated["excel_cells"]["master.usd_standard_cost"] == "#N/A"
    added, missing = sheet["items"][1:]
    assert added["reference_raw"] == invalid[3]["D"]
    assert added["master_data"]["part_number"] == "Nuevo"
    assert "usd_standard_cost" not in added["master_data"]
    assert added["excel_cells"]["master.usd_standard_cost"] == "#VALUE!"
    assert added["excel_cells"]["master.part_number"] == "  Nuevo  "
    assert missing["excel_cells"]["reference_raw"] is None
    assert missing["excel_cells"]["master.part_number"] == "Sin referencia"
    source = get(env, f"{SHIPMENTS}/{missing['id']}/excel-source")
    assert {
        "column": "J",
        "header": "Dato extra",
        "value": "Dato sin mapear",
        "formula": False,
    } in source["cells"]
    forbidden = env["client"].get(
        f"{WORKBOOK}/pending", params=owner, headers=env["headers"]("two")
    )
    assert forbidden.status_code == 403
    assert preview(env, invalid)["review_token"] is None

    corrected = {2: {**invalid[2], "Z": "150"}, 3: {**invalid[3], "Z": "200"}, 4: row(103, 44)}
    result = confirm(env, preview(env, corrected))
    assert (result["imported"], result["updated"], result["pending"]) == (0, 3, 0)
    assert get(env, f"{SHIPMENTS}/{missing['id']}")["reference_raw"] == corrected[4]["D"]
    assert get(env, f"{WORKBOOK}/pending", **owner) == []
    for shipment, cost in [(original, "150"), (added, "200")]:
        assert get(env, f"{SHIPMENTS}/{shipment['id']}")["master_data"]["usd_standard_cost"] == cost


def test_upload_checks_access_and_rejects_concurrent_edits(local_financial_environment):
    env = local_financial_environment
    first = preview(env, {2: row(201, G="Inicial")})
    confirm(env, first)
    shipment = get(env, SHIPMENTS)["items"][0]
    latest = {2: row(201, G="Desde excel"), 3: row(202, 48, G="Otra fila")}
    review = preview(env, latest)
    assert review["counts"] == {"NEW": 1, "UPDATE": 1, "UNCHANGED": 0, "REVIEW": 0}
    confirm(env, review, role="admin", status=409)
    preview(env, latest, role="manager", status=403)
    preview(env, latest, role="two", status=403)
    preview(env, latest, filename="Master DENI.xlsx", status=422)
    changed = patch(env, shipment, master_data={"part_number": "Edición concurrente"})
    assert "desde la revisión" in confirm(env, review, status=409)["detail"]
    assert get(env, f"{SHIPMENTS}/{shipment['id']}") == changed
    assert get(env, SHIPMENTS)["total"] == 1


def test_reference_and_sec_disagreement_preserves_each_record(local_financial_environment):
    env = local_financial_environment
    confirm(env, preview(env, {2: row(211, G="Primera"), 3: row(212, 43, G="Segunda")}))
    previous = get(env, SHIPMENTS)
    data = {2: row(211, 43, G="Dato ambiguo")}
    review = preview(env, data)
    assert review["counts"] == {"NEW": 1, "UPDATE": 0, "UNCHANGED": 0, "REVIEW": 0}
    assert review["rows"][0]["review_state"] is None
    stale = preview(env, data, role="admin")
    result = confirm(env, review)
    assert (result["imported"], result["updated"], result["pending"]) == (1, 0, 0)
    assert "desde la revisión" in confirm(env, stale, role="admin", status=409)["detail"]
    assert preview(env, data)["review_token"] is None
    assert get(env, SHIPMENTS)["total"] == 3
    for shipment in previous["items"]:
        assert get(env, f"{SHIPMENTS}/{shipment['id']}") == shipment


def test_upload_parts_acknowledge_retries_and_review_in_background(
    local_financial_environment, monkeypatch
):
    env = local_financial_environment
    monkeypatch.setattr(master_uploads, "PART_SIZE", 128)
    content = book({"Master template": {1: HEADER, 2: row(222, G="NP-PARTES")}})
    assert len(content) > 128
    client = env["client"]
    headers = env["headers"]("one")
    path = f"{WORKBOOK}/uploads/{uuid4()}"
    data = {"owner_id": str(env["users"]["one"]["id"]), "filename": FILENAME, "size": len(content)}
    response = client.post(path, headers=headers, json=data)
    assert response.status_code == 200, response.text
    assert response.json() == {"part_size": 128, "received": 0}
    assert client.get(path, headers=env["headers"]("two")).status_code == 404

    def send(offset, part):
        return client.post(f"{path}/part?offset={offset}", content=part, headers=headers)

    assert send(128, content[128:256]).status_code == 409
    assert send(0, content[:127]).status_code == 422
    assert send(0, content[:129]).status_code == 413
    assert send(0, content[:128]).json()["received"] == 128
    assert send(0, content[:128]).json()["received"] == 128
    assert send(0, b"X" * 128).status_code == 409
    assert client.post(path, headers=headers, json=data).json()["received"] == 128

    entered, release = Event(), Event()
    review_upload = master_sync.review_upload

    def paused_review(*args):
        entered.set()
        assert release.wait(timeout=5)
        return review_upload(*args)

    monkeypatch.setattr(master_sync, "review_upload", paused_review)
    try:
        for offset in range(128, len(content), 128):
            receipt = send(offset, content[offset : offset + 128])
            assert receipt.status_code == 200, receipt.text
            assert receipt.json()["received"] == min(offset + 128, len(content))
        assert entered.wait(timeout=2)
        assert client.get(path, headers=headers).json() == {"state": "processing"}
        assert send(offset, content[offset:]).json()["received"] == len(content)
        assert get(env, SHIPMENTS)["total"] == 0
    finally:
        release.set()

    deadline = monotonic() + 5
    while monotonic() < deadline:
        status = client.get(path, headers=headers).json()
        if status["state"] != "processing":
            break
        sleep(0.025)
    assert status["state"] == "ready", status
    assert status["preview"]["counts"]["NEW"] == 1
    assert confirm(env, status["preview"])["imported"] == 1
    assert get(env, SHIPMENTS)["items"][0]["master_data"]["part_number"] == "NP-PARTES"
    uploads = env["app"].state.workbook_uploads
    assert not next(iter(uploads.entries.values())).path.exists()


def test_reference_index_includes_repeated_source_rows_and_respects_master_access(
    local_financial_environment,
):
    env = local_financial_environment
    owner = str(env["users"]["one"]["id"])
    other = str(env["users"]["two"]["id"])
    confirm(
        env,
        preview(
            env,
            {
                2: row(1),
                3: row(2, D="  rm2-0042ai26-m23-mat  "),
                4: row(3, D="REFERENCIA-ANTERIOR"),
                5: row(4, D=""),
            },
        ),
    )
    response = env["client"].post(
        f"{WORKBOOK}/preview",
        params={"owner_id": other, "filename": "Otro master.xlsx"},
        content=book({"Master template": {1: HEADER, 2: row(1)}}),
        headers=env["headers"]("two"),
    )
    assert response.status_code == 200, response.text
    confirm(env, response.json(), role="two")

    result = get(
        env, "/api/v1/masters/shipments", owner_id=owner, q="REFERENCIA-ANTERIOR", sheet=True
    )
    assert result["total"] == 1
    entries = result["reference_entries"]
    assert len(entries) == 3
    assert {entry["owner_id"] for entry in entries} == {owner}
    assert {entry["reference"] for entry in entries} == {
        REFERENCE,
        "  rm2-0042ai26-m23-mat  ",
        "REFERENCIA-ANTERIOR",
    }
    assert {entry["row"] for entry in entries} == {2, 3, 4}
    assert all(entry["filename"] == FILENAME for entry in entries)
    home_entries = get(env, "/api/v1/masters/reference-entries")
    assert sorted(home_entries, key=lambda entry: entry["id"]) == sorted(
        entries, key=lambda entry: entry["id"]
    )
    assert get(env, "/api/v1/masters/reference-entries", role="two")[0]["owner_id"] == other

    result = get(env, "/api/v1/masters/shipments", role="manager", owner_id=owner, sheet=True)
    assert len(result["reference_entries"]) == 4
    assert {entry["owner_id"] for entry in result["reference_entries"]} == {owner, other}
    assert (
        len([entry for entry in result["reference_entries"] if entry["reference"] == REFERENCE])
        == 2
    )

    home_entries = get(env, "/api/v1/masters/reference-entries", role="manager")
    assert sorted(home_entries, key=lambda entry: entry["id"]) == sorted(
        result["reference_entries"], key=lambda entry: entry["id"]
    )
