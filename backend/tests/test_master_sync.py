from uuid import UUID

from sqlalchemy import select

from app.models import ReconciliationLog, ShipmentIdentifier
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
    assert get(env, f"{SHIPMENTS}/{untouched['id']}") == untouched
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


def test_reference_and_sec_disagreement_requires_review(local_financial_environment):
    env = local_financial_environment
    confirm(env, preview(env, {2: row(211, G="Primera"), 3: row(212, 43, G="Segunda")}))
    previous = get(env, SHIPMENTS)
    review = preview(env, {2: row(211, 43, G="Dato ambiguo")})
    assert review["counts"] == {"NEW": 0, "UPDATE": 0, "UNCHANGED": 0, "REVIEW": 1}
    assert review["review_token"] is None
    assert review["rows"][0]["issues"] == ["La referencia y el SEC identifican filas distintas."]
    assert get(env, SHIPMENTS) == previous
