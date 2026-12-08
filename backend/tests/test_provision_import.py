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


def excel(template, rows):
    output = io.BytesIO()
    with ZipFile(io.BytesIO(template)) as source, ZipFile(output, "w") as target:
        sheet = "xl/worksheets/sheet1.xml"
        for filename in source.namelist():
            if filename != sheet:
                target.writestr(filename, source.read(filename))
        table = ET.fromstring(source.read(sheet))
        sheet_data = table.find(SHEET_NS + "sheetData")
        for index, values in enumerate(rows, 2):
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
