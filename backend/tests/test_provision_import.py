import base64
import io
from decimal import Decimal
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from app.xlsx import SHEET_NS, open_workbook
from tests.test_finance import api, balances, invoice, provision
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

PATH = "/provisions/import"
MONTH = "2026-11-01"


def download_template(e):
    response = e["client"].get(
        "/api/v1/finance" + PATH + "/template", headers=e["headers"]("finance")
    )
    assert response.status_code == 200
    assert "Plantilla_Provisiones.xlsx" in response.headers["content-disposition"]
    return response.content


def excel(template, rows, *, headers=None, sheet_name=None):
    output = io.BytesIO()
    with ZipFile(io.BytesIO(template)) as source, ZipFile(output, "w") as target:
        sheet = "xl/worksheets/sheet1.xml"
        for filename in source.namelist():
            if filename == "xl/workbook.xml" and sheet_name:
                workbook = ET.fromstring(source.read(filename))
                workbook.find(f".//{SHEET_NS}sheet").set("name", sheet_name)
                target.writestr(filename, ET.tostring(workbook))
            elif filename != sheet:
                target.writestr(filename, source.read(filename))
        table = ET.fromstring(source.read(sheet))
        sheet_data = table.find(SHEET_NS + "sheetData")
        if headers:
            sheet_data.clear()
        for index, values in enumerate([headers, *rows] if headers else rows, 1 if headers else 2):
            row = ET.SubElement(sheet_data, SHEET_NS + "row", {"r": str(index)})
            for column, value in enumerate(values):
                cell = ET.SubElement(
                    row, SHEET_NS + "c", {"r": f"{chr(65 + column)}{index}", "t": "inlineStr"}
                )
                ET.SubElement(ET.SubElement(cell, SHEET_NS + "is"), SHEET_NS + "t").text = value
        target.writestr(sheet, ET.tostring(table))
    return dict(
        filename="Provisiones noviembre.xlsx",
        period_month=MONTH,
        content_base64=base64.b64encode(output.getvalue()).decode(),
    )


def test_provision_workbook_preview_registers_month_and_reconciles_atomically(
    local_financial_environment,
):
    e = local_financial_environment
    shipment = create_shipment(e)
    invoice(e, shipment, "1400", month=MONTH, number="P-EXCEL")
    template = download_template(e)
    with open_workbook(template) as book:
        _, headers, _ = next(book.rows("Provisiones"))
    assert list(headers.values()) == [
        "Referencia",
        "Proveedor",
        "Concepto",
        "Fecha de provisión",
        "Moneda",
        "Importe",
        "Cargos extra",
        "Empresa",
        "Línea",
    ]
    rows = [
        [
            shipment["reference_raw"],
            "Example Test Carrier",
            "FLETE",
            "03/11/2026",
            "USD",
            "1,234.00",
        ],
        [
            shipment["reference_raw"],
            "Example Test Carrier",
            "FREIGHT",
            "2026-11-08",
            "USD",
            "200.10",
            "50",
        ],
    ]
    invalid = excel(template, [rows[0], [*rows[1][:3], "2026-12-01", *rows[1][4:]]])
    api(e, "post", PATH + "/preview", invalid, role="one", expected=403)
    issues = api(e, "post", PATH + "/preview", invalid)
    assert issues["ready"] == 1 and issues["review"] == 1
    assert issues["rows"][1]["row"] == 3 and "mes seleccionado" in issues["rows"][1]["reason"]
    api(
        e,
        "post",
        PATH + "/confirm",
        {**invalid, "preview_token": issues["preview_token"]},
        expected=409,
    )
    assert balances(e, MONTH)["items"] == []

    payload = excel(template, rows)
    preview = api(e, "post", PATH + "/preview", payload)
    assert preview["ready"] == 2 and preview["review"] == 0
    assert Decimal(preview["totals"]["USD"]) == Decimal("1484.10")
    assert [row["line"] for row in preview["rows"]] == [1, 2]
    assert balances(e, MONTH)["items"] == []
    command = {**payload, "preview_token": preview["preview_token"]}
    assert api(e, "post", PATH + "/confirm", command, expected=201)["imported"] == 2
    provisions = balances(e, MONTH)["items"]
    assert {row["provision_date"] for row in provisions} == {"2026-11-03", "2026-11-08"}
    assert sum(Decimal(row["closing_amount"]) for row in provisions) == Decimal("84.10")
    [saved_invoice] = api(e, "get", f"/invoices?month={MONTH}")["items"]
    assert Decimal(saved_invoice["applied_amount"]) == 1400
    repeated = api(e, "post", PATH + "/preview", payload)
    assert repeated["ready"] == 0 and repeated["duplicates"] == 2
    api(e, "post", PATH + "/confirm", command, expected=409)


def test_monthly_import_uses_free_lines_and_rejects_changed_duplicates(local_financial_environment):
    e = local_financial_environment
    shipment = create_shipment(e)
    provision(e, shipment, "20")
    template = download_template(e)
    row = [shipment["reference_raw"], "Example Test Carrier", "FREIGHT", "01/11/2026", "USD", "30"]
    payload = excel(template, [row])
    preview = api(e, "post", PATH + "/preview", payload)
    assert preview["rows"][0]["line"] == 2
    api(
        e,
        "post",
        PATH + "/confirm",
        {**payload, "preview_token": preview["preview_token"]},
        expected=201,
    )
    changed = excel(template, [[*row[:5], "31"]])
    result = api(e, "post", PATH + "/preview", changed)
    assert result["ready"] == 0 and result["review"] == 1
    assert "Indica la línea exacta" in result["rows"][0]["reason"]


def test_monthly_matrix_only_registers_new_open_amounts(local_financial_environment):
    e = local_financial_environment
    shipment = create_shipment(e, company_code="MXG")
    ref = shipment["reference_raw"]
    common = [ref, shipment["company_code"], "Example Test Carrier", "67110003"]
    payload = excel(
        download_template(e),
        [
            [*common, "", "135.12126", "ABIERTO"],
            [*common, "", "135.12126", "ABIERTO"],
            [*common, "90", "75", "ABIERTO"],
            [*common, "", "4000", "CANCELADO"],
            [*common, "", "-15", "ABIERTO"],
            [*common, "", "0", "ABIERTO"],
            ["", "", "", "", "", "4200", "TOTAL"],
            [
                "REFERENCIA/STORAGE",
                "MXG MXT",
                "Carrier / Broker",
                "ACCOUNT",
                "",
                "Provision Nov-2026",
                "STATUS",
            ],
            [*common, "", "22", "ABIERTO"],
        ],
        headers=[
            "REFERENCIA",
            "MXG MXT",
            "Carrier / Broker",
            "ACCOUNT",
            "Provision Oct-2026",
            "Provision Nov-2026",
            "STATUS",
        ],
        sheet_name="PROVISIÓN NOVIEMBRE 2026",
    )
    api(e, "post", PATH + "/preview", {**payload, "period_month": "2026-10-01"}, expected=422)
    initial = api(e, "post", PATH + "/preview", payload)
    assert initial["ready"] == 0 and initial["review"] == 2
    assert initial["monthly"] == {
        "column": "Provision Nov-2026",
        "carried": 1,
        "excluded": 2,
        "identified": 1,
        "repeated": 1,
        "groups": [
            {"id": 1, "supplier": "Example Test Carrier", "account": "67110003", "count": 1}
        ],
    }
    selection = {**payload, "monthly_currency": "USD", "monthly_date": "2026-11-30"}
    incomplete = api(e, "post", PATH + "/preview", selection)
    assert incomplete["ready"] == 1 and "Selecciona el concepto" in incomplete["rows"][0]["reason"]
    selection["monthly_concepts"] = {"1": "FREIGHT"}
    preview = api(e, "post", PATH + "/preview", selection)
    assert preview["ready"] == 2 and preview["review"] == 0
    assert Decimal(preview["totals"]["USD"]) == Decimal("157.1213")
    assert preview["rows"][0]["row"] == 2 and preview["rows"][0]["date"] == "2026-11-30"
    assert preview["rows"][1]["row"] == 10 and preview["rows"][1]["concept"] == "STORAGE"
    command = {**selection, "preview_token": preview["preview_token"]}
    api(e, "post", PATH + "/confirm", {**command, "monthly_currency": "MXN"}, expected=409)
    assert balances(e, MONTH)["items"] == []
    assert api(e, "post", PATH + "/confirm", command, expected=201)["imported"] == 2
    assert api(e, "post", PATH + "/preview", selection)["duplicates"] == 2


def test_monthly_partial_registration_preserves_pending_rows_for_the_same_file(
    local_financial_environment,
):
    e = local_financial_environment
    shipment = create_shipment(e, company_code="MXG")
    common = [shipment["reference_raw"], "MXG", "Example Test Carrier"]
    payload = excel(
        download_template(e),
        [
            [*common, "67110003", "150", "ABIERTO"],
            [*common, "67110004", "52.2525000000001", "ABIERTO"],
            ["MISSING-REFERENCE", *common[1:], "67110004", "22", "ABIERTO"],
        ],
        headers=[
            "REFERENCIA",
            "MXG MXT",
            "Carrier / Broker",
            "ACCOUNT",
            "Provision Nov-2026",
            "STATUS",
        ],
        sheet_name="PROVISIÓN NOVIEMBRE 2026",
    )
    payload.update(
        monthly_currency="USD", monthly_date="2026-11-30", monthly_concepts={"1": "FREIGHT"}
    )
    first = api(e, "post", PATH + "/preview", payload)
    assert (first["ready"], first["review"]) == (1, 2)
    assert Decimal(first["rows"][1]["amount"]) == Decimal("52.2525")
    command = {**payload, "preview_token": first["preview_token"]}
    api(e, "post", PATH + "/confirm", command, expected=409)
    assert balances(e, MONTH)["items"] == []
    command["ready_only"] = True
    saved = api(e, "post", PATH + "/confirm", command, expected=201)
    assert (saved["imported"], saved["pending"]) == (1, 2)
    api(e, "post", PATH + "/confirm", command, expected=409)
    assert len(balances(e, MONTH)["items"]) == 1

    resumed = api(e, "post", PATH + "/preview", {**payload, "monthly_concepts": {}})
    assert (resumed["ready"], resumed["review"], resumed["duplicates"]) == (0, 2, 1)
    payload["monthly_concepts"] = {"1": "BROKER", "2": "FREIGHT"}
    second = api(e, "post", PATH + "/preview", payload)
    assert (second["ready"], second["review"], second["duplicates"]) == (1, 1, 1)
    assert second["rows"][0]["concept"] == "FREIGHT"
    assert second["rows"][1]["line"] == 2
    assert "Referencia no encontrada" in second["rows"][2]["reason"]
    api(
        e,
        "post",
        PATH + "/confirm",
        {**payload, "preview_token": second["preview_token"], "ready_only": True},
        expected=201,
    )
    items = balances(e, MONTH)["items"]
    assert sorted((row["line_no"], row["charge_code"]) for row in items) == [
        (1, "FREIGHT"),
        (2, "FREIGHT"),
    ]
    assert sum(Decimal(row["total_amount"]) for row in items) == Decimal("202.2525")
