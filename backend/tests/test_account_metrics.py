"""Direction and line-level account metrics, including recovery of old imports."""

import io
import zipfile
from decimal import Decimal
from xml.sax.saxutils import escape

import pytest

from app.invoice_excel import read_consolidated
from app.local_schema import SCHEMA_VERSION, initialize_local
from tests.test_analytics import by, invoice_details, overview
from tests.test_finance import api, invoice
from tests.test_import_detection import invoice_row
from tests.test_integration import create_shipment
from tests.test_integration import database as database
from tests.test_integration import environment as environment
from tests.test_invoice_import import payload, workbook
from tests.test_local import local_financial_environment as local_financial_environment


def accounts_workbook(rows, accounts, *, ae_header="ACCOUNT"):
    xml = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(workbook(rows=rows))) as source,
        zipfile.ZipFile(xml, "w") as target,
    ):
        for name in source.namelist():
            value = source.read(name)
            if name.endswith("sheet1.xml"):
                content = value.decode()
                for index, account in enumerate([ae_header, *accounts], 1):
                    marker = f'<row r="{index}">'
                    start = content.index("</row>", content.index(marker))
                    cells = (
                        f'<c r="AE{index}" t="inlineStr"><is><t>{escape(account)}</t></is></c>'
                        f'<c r="AG{index}" t="inlineStr"><is><t>{"ACCOUNT" if index == 1 else "99999999"}</t></is></c>'
                    )
                    content = content[:start] + cells + content[start:]
                value = content.encode()
            target.writestr(name, value)
    return xml.getvalue()


def test_account_reads_ae_not_ag_and_retains_numeric_identifiers():
    rows = [invoice_row("EXAMPLE", number=str(i)) for i in range(4)]
    parsed = read_consolidated(
        accounts_workbook(rows, ["00123456", "67110002.0", "", "buscar CAPEX"])
    )
    assert [row["account_code"] for row in parsed["rows"]] == ["00123456", "67110002", None, None]
    assert parsed["rows"][-1]["source"]["ACCOUNT"] == "buscar CAPEX"
    assert (
        read_consolidated(accounts_workbook(rows, ["123"] * 4, ae_header="MISSING"))["rows"][0][
            "account_code"
        ]
        is None
    )


def account_case(env):
    ref1 = create_shipment(
        env, company_code="MXG", operation_code="AI", ship_date="2026-10-03", business_unit="M23"
    )
    ref2 = create_shipment(
        env, company_code="MXG", operation_code="AE", ship_date="2026-10-04", business_unit="M01"
    )
    ref3 = create_shipment(
        env, company_code="MXG", operation_code="A3", ship_date="2026-10-05", business_unit="M01"
    )
    shared = invoice_row(
        ref1["reference_raw"] + "//" + ref2["reference_raw"],
        "OCTUBRE",
        company="MXG",
        number="SHARED-ACCOUNT",
    )
    shared[9] = "500.0001"
    extra = invoice_row(ref2["reference_raw"], "OCTUBRE", company="MXG", number="SHARED-ACCOUNT")
    extra[9] = "100"
    unknown = invoice_row(ref3["reference_raw"], "OCTUBRE", company="MXG", number="UNKNOWN-ACCOUNT")
    unknown[9] = "50"
    rows = [shared, extra, unknown]
    old = payload(workbook(rows=rows))
    ready = api(env, "post", "/import/preview", old)
    assert ready["counts"]["READY"] == 2
    api(
        env,
        "post",
        "/import/confirm",
        {**old, "selected": [g["key"] for g in ready["groups"]]},
        expected=201,
    )
    before = {row["id"]: row for row in api(env, "get", "/invoices")["items"]}
    assert Decimal(by(overview(env), "account")["__unassigned__"]["billing"]["billed"]) == Decimal(
        "650.0001"
    )
    current = payload(accounts_workbook(rows, ["67110002", "67130000", ""]))
    result = api(env, "post", "/import/preview", current)
    assert result["counts"]["DUPLICATE"] == 2
    group = next(g for g in result["groups"] if g["invoice_number"] == "SHARED-ACCOUNT")
    assert group["account_update_count"] == 3
    assert group["account_recovery_status"] == "READY"
    assert result["account_summary"] == {
        "distinct_accounts": 2,
        "assigned_rows": 2,
        "unassigned_rows": 1,
        "recoverable_invoices": 1,
        "recoverable_lines": 3,
        "review_invoices": 0,
        "complete_invoices": 0,
    }
    assert len(group["rows"]) == 3
    assert [r["account_code"] for r in group["rows"]] == ["67110002", "67110002", "67130000"]
    # A changed total cannot enrich historical lines.
    changed = [list(row) for row in rows]
    changed[0][9] = "505"
    mismatch = api(
        env,
        "post",
        "/import/preview",
        payload(accounts_workbook(changed, ["67110002", "67130000", ""])),
    )
    assert all(g["account_update_count"] == 0 for g in mismatch["groups"])
    assert mismatch["account_summary"]["review_invoices"] == 1
    # A different source month must not prevent safe metadata-only recovery;
    # no existing accounting period is moved.
    corrected_month = [list(row) for row in rows]
    for row in corrected_month:
        row[6] = "NOVIEMBRE"
    updated_file = payload(accounts_workbook(corrected_month, ["67110002", "67130000", ""]))
    shifted = api(env, "post", "/import/preview", {**updated_file, "use_source_period": True})
    assert shifted["account_summary"]["recoverable_lines"] == 3
    assert api(
        env,
        "post",
        "/import/accounts/confirm",
        {**updated_file, "use_source_period": True, "account_keys": [group["key"]]},
    ) == {"updated": 1, "lines": 3}
    after = {row["id"]: row for row in api(env, "get", "/invoices")["items"]}
    assert set(before) == set(after)
    for id_, prior in before.items():
        assert after[id_]["net_amount"] == prior["net_amount"]
        assert after[id_]["row_version"] == prior["row_version"]
        assert after[id_]["accounting_period"] == prior["accounting_period"]
        assert [line["id"] for line in after[id_]["lines"]] == [
            line["id"] for line in prior["lines"]
        ]
    assert all(
        g["account_update_count"] == 0
        for g in api(env, "post", "/import/preview", current)["groups"]
    )
    data = overview(env, company="MXG")
    accounts = by(data, "account")
    assert {key: Decimal(row["billing"]["billed"]) for key, row in accounts.items()} == {
        "67110002": Decimal("500.0001"),
        "67130000": Decimal("100"),
        "__unassigned__": Decimal("50"),
    }
    direction = by(data, "direction")
    assert direction["INBOUND"]["operations"] == direction["OUTBOUND"]["operations"] == 1
    assert Decimal(direction["INBOUND"]["billing"]["billed"]) == Decimal("250.0001")
    assert Decimal(direction["OUTBOUND"]["billing"]["billed"]) == Decimal("350")
    assert Decimal(direction["__unassigned__"]["billing"]["billed"]) == Decimal("50")
    selected = invoice_details(
        env, columns={"filters": {"account_code": ["67110002"], "direction": ["OUTBOUND"]}}
    )
    assert selected["total"] == 1
    assert Decimal(selected["items"][0]["selection"]["net_amount"]) == Decimal("250")
    assert len(selected["items"][0]["selection"]["line_ids"]) == 1
    m01 = by(overview(env, business_unit="M01"), "account")
    assert Decimal(m01["67110002"]["billing"]["billed"]) == Decimal("250")
    # Fresh imports persist accounts immediately.
    fresh = invoice_row(ref1["reference_raw"], "OCTUBRE", company="MXG", number="NEW-ACCOUNT")
    new = payload(accounts_workbook([fresh], ["67110002"]))
    p = api(env, "post", "/import/preview", new)
    api(env, "post", "/import/confirm", {**new, "selected": [p["groups"][0]["key"]]}, expected=201)
    assert Decimal(by(overview(env), "account")["67110002"]["billing"]["billed"]) == Decimal(
        "1000.0001"
    )


def test_accounts_and_directions_local(local_financial_environment):
    account_case(local_financial_environment)


@pytest.mark.integration
def test_accounts_and_directions_postgresql(environment):
    account_case(environment)


def test_sqlite_version_8_upgrade_preserves_invoices(local_financial_environment):
    env = local_financial_environment
    shipment = create_shipment(env)
    created = invoice(env, shipment)
    with env["admin_engine"].begin() as connection:
        connection.exec_driver_sql("DROP TABLE invoice_line_accounts")
        connection.exec_driver_sql("UPDATE local_schema_version SET version = 8")
    initialize_local(env["admin_engine"], env["app"].state.session_factory)
    with env["admin_engine"].connect() as connection:
        assert (
            connection.exec_driver_sql("SELECT version FROM local_schema_version").scalar_one()
            == SCHEMA_VERSION
        )
        assert connection.exec_driver_sql("PRAGMA foreign_key_check").all() == []
    stored = api(env, "get", "/invoices")["items"][0]
    assert stored["id"] == created["id"]
    assert stored["net_amount"] == created["net_amount"]
    assert stored["lines"][0]["id"] == created["lines"][0]["id"]
    assert stored["lines"][0]["account_code"] is None
