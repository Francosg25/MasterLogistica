import base64
from datetime import date
from io import BytesIO
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.master_layouts import LAYOUTS
from app.models import ReconciliationLog
from app.pilot_import import append_records, inferred_master, read_master
from app.references import normalize_reference
from tests.test_finance import api
from tests.test_import_detection import invoice_row
from tests.test_integration import create_shipment
from tests.test_integration import database as database
from tests.test_integration import environment as environment
from tests.test_invoice_import import payload
from tests.test_invoice_import import workbook as invoice_book
from tests.test_local import local_financial_environment as local_financial_environment

MASTER = "/api/v1/masters"
REF = "RM2-0042AI26-M23-MAT"
XML_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'


def book(sheets, *, use1904=False, hidden_rows=()):
    """Build small synthetic workbooks with their original column letters, including empty columns."""
    stream = BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        # Identical cells must produce identical bytes: the import compares file hashes.
        def write(name, content):
            archive.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)

        names = "".join(
            f'<sheet name={quoteattr(name)} sheetId="{i}" r:id="r{i}"/>'
            for i, name in enumerate(sheets, 1)
        )
        write(
            "xl/workbook.xml",
            f'<workbook {XML_NS} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f'<workbookPr date1904="{int(use1904)}"/><sheets>{names}</sheets></workbook>',
        )
        rels = []
        for i, rows in enumerate(sheets.values(), 1):
            rels.append(f'<Relationship Id="r{i}" Target="worksheets/sheet{i}.xml"/>')
            xml_rows = []
            for number, row in rows.items():
                cells = ""
                for column, value in row.items():
                    ref = f"{column}{number}"
                    if isinstance(value, tuple):
                        cells += (
                            f'<c r="{ref}"><f>{escape(value[0])}</f><v>{escape(value[1])}</v></c>'
                        )
                    else:
                        cells += (
                            f'<c r="{ref}" t="inlineStr"><is><t>{escape(str(value))}</t></is></c>'
                        )
                hidden = ' hidden="1"' if number in hidden_rows else ""
                xml_rows.append(f'<row r="{number}"{hidden}>{cells}</row>')
            write(
                f"xl/worksheets/sheet{i}.xml",
                f"<worksheet {XML_NS}><sheetData>{''.join(xml_rows)}</sheetData></worksheet>",
            )
        write("xl/_rels/workbook.xml.rels", f"<Relationships>{''.join(rels)}</Relationships>")
    return stream.getvalue()


def request(env, content, who="one", **options):
    return {
        "owner_id": str(env["users"][who]["id"]),
        "filename": "Master de ejemplo.xlsx",
        "content_base64": base64.b64encode(content).decode(),
        **options,
    }


def submit(env, action, body, *, role="one", status=200):
    response = env["client"].post(
        f"{MASTER}/import/{action}",
        json=body,
        headers=env["headers"](role),
    )
    assert response.status_code == status, response.text
    return response.json()


def get(env, path, role="one", **params):
    response = env["client"].get(path, headers=env["headers"](role), params=params)
    assert response.status_code == 200, response.text
    return response.json()


def master_import_case(env, operator="one"):
    existing = create_shipment(env, name=operator, company_code="MXG", sender="Registro conservado")
    alias = existing["reference_raw"]
    response = env["client"].patch(
        f"/api/v1/shipments/{existing['id']}",
        json={"expected_version": existing["row_version"], "reference_raw": alias + ".DMR"},
        headers=env["headers"](operator),
    )
    assert response.status_code == 200, response.text
    duplicate = REF.replace("0042", "0043")
    header = {
        "A": "Unidad de negocio",
        "B": "NP",
        "C": "Referencia",
        "D": "SHIP DATE",
        "E": "Tipo de operación",
        "F": "Empresa",
        "G": "Qty pcs.",
        "H": "Estatus",
        "I": "Owner",
        "J": "SEC",
        "K": "Campo local",
        "L": "Pedimento",
    }
    rows = {
        1: {"A": "MASTER ANUAL · EJEMPLO"},
        5: header,
        6: {"C": REF + ".1", "A": "M23", "B": "PN-MOV"},
        7: {
            "C": REF,
            "D": (date(2026, 10, 4) - date(1899, 12, 30)).days,
            "E": "AIR IMPO",
            "F": "MXG",
            "B": "00123-XYZ",
            "G": ("8*5", "40"),
            "H": "En tránsito",
            "J": "1000",
            "K": "Dato no mapeado",
            "L": "0001234",
        },
        8: {"C": alias, "F": "MXG", "B": "NO DEBE SOBRESCRIBIR"},
        11: {"C": duplicate, "F": "MXG", "B": "Fila repetida 1"},
        12: {"C": duplicate, "F": "MXG", "B": "Fila repetida 2"},
        14: {"C": REF.replace("0042", "0045"), "D": "31/02/2026", "F": "LOCAL"},
        15: {"C": REF.replace("0042", "0046") + ".1", "F": "MXG"},
    }
    inp = request(
        env,
        book({"2026": rows, "DENI": {1: header, 2: {"C": "IGNORADA"}}}),
        who=operator,
        default_company="MXG",
    )
    preview = submit(env, "preview", inp, role=operator)
    assert preview["sheet"] == "2026" and preview["header_row"] == 5
    assert preview["counts"] == {"READY": 2, "DUPLICATE": 3, "REVIEW": 2}
    assert preview["ignored_columns"] == ["K · Campo local"]
    invalid_date = next(row for row in preview["rows"] if row["row"] == 14)
    assert invalid_date["status"] == "REVIEW" and invalid_date["company"] == "LOCAL"
    assert invalid_date["business_unit"] == "M23" and invalid_date["ship_date"] is None
    assert [row["row"] for row in preview["rows"] if row["status"] == "READY"] == [6, 7]
    assert "alias" in next(row["issues"][0] for row in preview["rows"] if row["row"] == 8)
    assert get(env, f"{MASTER}/shipments", role=operator)["total"] == 1

    body = {**inp, "sheet": "2026", "review_token": preview["review_token"]}
    submit(env, "confirm", {**body, "default_company": "MXT"}, role=operator, status=409)
    assert get(env, f"{MASTER}/shipments", role=operator)["total"] == 1
    result = submit(env, "confirm", body, role=operator, status=201)
    assert result == {"imported": 2, "skipped": 5, "sheet": "2026"}
    submit(env, "confirm", body, role=operator, status=409)
    after = get(
        env, f"{MASTER}/shipments", role=operator, sort_by="master.sec", sort_direction="asc"
    )
    assert after["total"] == 3
    by_ref = {row["reference_raw"]: row for row in after["items"]}
    root, movement = by_ref[REF], by_ref[REF + ".1"]
    assert movement["parent_shipment_id"] == root["id"] and movement["movement_number"] == 1
    assert root["reference_sequence"] == movement["reference_sequence"] + 1
    assert root["reference_sequence"] != 1000
    assert root["master_data"]["part_number"] == "00123-XYZ"
    assert root["master_data"]["pedimento"] == "0001234"
    assert root["master_data"]["pieces"] == "40"
    assert root["ship_date"] == "2026-10-04" and root["status"] == "IN_TRANSIT"
    assert by_ref[alias + ".DMR"]["sender"] == "Registro conservado"
    result_page = get(
        env,
        f"{MASTER}/shipments",
        role=operator,
        sort_by="master.part_number",
        sort_direction="asc",
        limit=1,
        offset=1,
    )
    assert result_page["items"][0]["reference_raw"] == movement["reference_raw"]
    assert get(env, f"{MASTER}/shipments", role=operator, q="0001234")["total"] == 1
    with Session(env["runtime_engine"]) as session:
        log = session.scalar(
            select(ReconciliationLog).where(
                ReconciliationLog.rule_version == "MASTER_XLSX_V1",
                ReconciliationLog.after_values["reference_raw"].as_string() == REF,
            )
        )
        assert log.after_values["source_metadata"]["master_import"]["row"] == 7
        assert len(log.after_values["source_metadata"]["master_import"]["sha256"]) == 64

    invoices = invoice_book(rows=[invoice_row(REF, company="MXG")])
    review = api(
        env,
        "post",
        "/import/preview",
        payload(invoices, use_source_period=True, create_suppliers=True),
    )
    assert review["counts"]["READY"] == 1


def test_import_master_keeps_identity_links_and_values(local_financial_environment):
    master_import_case(local_financial_environment)


def test_pilot_import_keeps_new_rows_and_original_columns(local_financial_environment, tmp_path):
    env = local_financial_environment
    original = create_shipment(env, company_code="MXG", sender="Registro editado")
    old_reference = original["reference_raw"]
    response = env["client"].patch(
        f"/api/v1/shipments/{original['id']}",
        json={"expected_version": original["row_version"], "reference_raw": old_reference + ".DMR"},
        headers=env["headers"]("one"),
    )
    assert response.status_code == 200, response.text
    original = response.json()

    path = tmp_path / "Master anual Alexa(2).xlsx"
    header = {"C": "Referencia", "F": "Empresa", "K": "Campo local", "S": "Pedimento 12-123-4567"}
    path.write_bytes(
        book(
            {
                "Master template": {
                    1: header,
                    2: {"C": REF, "F": "MXG", "K": " Primera fila ", "S": "0001234"},
                    3: {"C": REF + ".1", "F": "MXG", "K": ("9*5", "45")},
                    4: {"C": old_reference, "F": "MXG", "K": "Cambios que no deben aplicarse"},
                    5: {"K": "Fila sin referencia"},
                    6: {"C": "#N/A", "F": "MXG"},
                    1_048_570: {"C": REF.lower(), "F": "MXT", "K": "Última fila"},
                }
            }
        )
    )
    assert inferred_master(path.name) == "ALEXA"
    records, invalid = read_master(path, "ALEXA")
    assert len(records) == 4 and invalid == [6]
    keys = {item.normalized for item in records}
    with env["app"].state.session_factory.begin() as session:
        assert append_records(session, records, {normalize_reference(old_reference)}) == (3, 0)
    with env["app"].state.session_factory.begin() as session:
        with pytest.raises(ValueError, match="Cambió el master"):
            append_records(session, records, set())
        assert append_records(session, records, keys) == (0, 0)

    assert get(env, f"/api/v1/shipments/{original['id']}") == original
    shipments = get(env, f"{MASTER}/shipments")["items"]
    assert len(shipments) == 4
    root = next(row for row in shipments if row["reference_raw"] == REF)
    movement = next(row for row in shipments if row["reference_raw"] == REF + ".1")
    duplicate = next(row for row in shipments if row["reference_raw"] == REF.lower())
    assert movement["parent_shipment_id"] == root["id"] and movement["movement_number"] == 1
    assert root["master_data"]["pedimento"] == "0001234"
    assert duplicate["reference_normalized"] is None
    for row, number, value, formula in (
        (root, 2, " Primera fila ", False),
        (movement, 3, "45", True),
        (duplicate, 1_048_570, "Última fila", False),
    ):
        assert row["has_excel_source"]
        url = f"/api/v1/shipments/{row['id']}/excel-source"
        source = get(env, url)
        assert (source["filename"], source["sheet"], source["row"]) == (
            path.name,
            "Master template",
            number,
        )
        assert {
            "column": "K",
            "header": "Campo local",
            "value": value,
            "formula": formula,
        } in source["cells"]
        assert env["client"].get(url, headers=env["headers"]("two")).status_code == 404


@pytest.mark.integration
def test_import_master_under_postgres_role(environment):
    # NP and Qty pcs. belong to ALEXA (analyst 2), also in the PostgreSQL fixture.
    master_import_case(environment, operator="two")


def test_import_only_to_the_authorized_master_and_sheet(local_financial_environment):
    env = local_financial_environment
    sheet = {1: {"A": "Reference", "C": "MXG MXT"}, 2: {"A": REF, "C": "MXG"}}
    data = request(env, book({"Agosto": sheet, "Septiembre": sheet}))
    response = submit(env, "preview", data)
    assert response["sheets"] == ["Agosto", "Septiembre"] and response["review_token"] is None
    submit(env, "preview", data, role="manager", status=403)
    submit(env, "preview", {**data, "owner_id": str(env["users"]["two"]["id"])}, status=403)
    submit(env, "preview", {**data, "sheet": "Otra hoja"}, status=422)
    preview = submit(env, "preview", {**data, "sheet": "Septiembre"}, role="admin")
    assert preview["counts"]["READY"] == 1
    assert get(env, f"{MASTER}/shipments")["total"] == 0


@pytest.mark.parametrize("layout", ["MAG", "ALEXA", "DENI", "ANDREA", "NAT"])
def test_original_headers_keep_distinct_bl_fields(layout):
    from app.master_excel import inspect_sheet
    from app.xlsx import open_workbook

    source = LAYOUTS[layout]["fields"]
    headers = {f["source_column"]: f["label"] for f in source}
    with open_workbook(book({layout: {1: headers}})) as wb:
        actual = inspect_sheet(wb.rows(layout), LAYOUTS[layout])
        assert not actual.ignored and not actual.ambiguous
        assert {key: field["column"] for key, field in actual.mapping.items()} == {
            field["key"]: field["source_column"] for field in source
        }


def test_invalid_files_and_ambiguous_columns_are_actionable(local_financial_environment):
    env = local_financial_environment
    inp = request(env, b"not an xlsx")
    assert "xlsx válido" in submit(env, "preview", inp, status=422)["detail"]
    rows = {1: {"A": "Referencia", "C": "Reference", "D": "MXG MXT"}, 2: {"A": REF, "D": "MXG"}}
    inp = request(env, book({"ALEXA": rows}))
    assert "Encabezados repetidos" in submit(env, "preview", inp, status=422)["detail"]


def test_excel_serial_1904_and_shared_text(local_financial_environment):
    env = local_financial_environment
    header = {"D": "Referencia", "I": "SHIP DATE", "U": "MXG MXT", "S": "PEDIMENTO"}
    serial = (date(2026, 6, 12) - date(1904, 1, 1)).days
    data = book(
        {
            "ALEXA": {
                1: header,
                2: {"D": REF, "I": serial, "U": "MXT", "S": "REPLACE_WITH_SHARED"},
            }
        },
        use1904=True,
    )
    rebuilt = BytesIO()
    with ZipFile(BytesIO(data)) as original, ZipFile(rebuilt, "w", ZIP_DEFLATED) as output:
        for name in original.namelist():
            raw = original.read(name)
            if name.startswith("xl/worksheets/"):
                raw = raw.replace(
                    b'<c r="S2" t="inlineStr"><is><t>REPLACE_WITH_SHARED</t></is></c>',
                    b'<c r="S2" t="s"><v>0</v></c>',
                )
            output.writestr(name, raw)
        output.writestr(
            "xl/sharedStrings.xml",
            f"<sst {XML_NS}><si><r><t>000</t></r><r><t>129</t></r></si></sst>",
        )
    body = request(env, rebuilt.getvalue())
    preview = submit(env, "preview", body)
    assert preview["rows"][0]["ship_date"] == "2026-06-12"
    assert preview["counts"]["READY"] == 1
    submit(env, "confirm", {**body, "review_token": preview["review_token"]}, status=201)
    assert get(env, f"{MASTER}/shipments")["items"][0]["master_data"]["pedimento"] == "000129"


@pytest.mark.integration
def test_inline_sheet_order_under_postgres_role(environment):
    env = environment
    owner = env["users"]["one"]["id"]
    for origin in ("Norte", "Centro", "Sur"):
        result = env["client"].post(
            "/api/v1/shipments",
            params={"append_to_sheet": True},
            headers=env["headers"]("one"),
            json={
                "owner_id": str(owner),
                "company_code": "MXG",
                "process_code": "RM",
                "operation_code": "LI",
                "reference_year": 2026,
                "business_unit": "M23",
                "origin": origin,
            },
        )
        assert result.status_code == 201, result.text
    rows = get(env, f"{MASTER}/shipments", owner_id=owner, sheet=True)["items"]
    assert [row["origin"] for row in rows] == ["Norte", "Centro", "Sur"]
