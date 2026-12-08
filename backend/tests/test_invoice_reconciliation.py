from datetime import UTC, datetime
from decimal import Decimal
from uuid import UUID

from app.models import Provision
from tests.test_finance import api, invoice, provision
from tests.test_integration import create_shipment
from tests.test_local import local_financial_environment as local_financial_environment

BATCH = "/invoices/reconcile-batch"


def test_batch_preview_and_confirmation_share_balance_and_filter_lines(local_financial_environment):
    e = local_financial_environment
    shipment = create_shipment(e)
    other = create_shipment(e)
    month = "2026-11-01"
    main_line = dict(
        reference=shipment["reference_raw"], charge_code="FREIGHT", net_amount="942.5295"
    )
    other_line = dict(reference=other["reference_raw"], charge_code="FREIGHT", net_amount="100")
    newer = invoice(
        e, shipment, month=month, number="F-NEW", issue_date="2026-11-12", lines=[main_line]
    )
    older = invoice(
        e,
        shipment,
        month=month,
        number="F-OLD",
        issue_date="2026-11-07",
        lines=[main_line, other_line],
    )
    mxn = invoice(
        e,
        shipment,
        month=month,
        number="F-MXN",
        issue_date="2026-11-10",
        currency="MXN",
        lines=[main_line],
    )
    reasons = api(e, "get", f"/invoices/{older['id']}/pending-reasons")
    assert len(reasons) == 2
    assert all(reason.startswith("Sin provisión") for reason in reasons.values())
    december = "2026-12-01"
    main_provision = provision(e, shipment, amount="1234", month=december, approve=False)
    other_provision = provision(e, other, amount="100", month=december, approve=False)
    # Reproduce provisions approved before the application retried invoices on approval.
    with e["app"].state.session_factory.begin() as session:
        for item in (main_provision, other_provision):
            row = session.get(Provision, UUID(item["id"]))
            row.status = "OPEN"
            row.approved_at = datetime.now(UTC)
            row.approved_by_id = e["users"]["finance"]["id"]

    selection = dict(
        from_month=month,
        to_month=month,
        period_month=december,
        supplier_id=str(e["supplier_id"]),
        reference=shipment["reference_raw"],
    )
    api(e, "post", BATCH + "/preview", selection, role="one", expected=403)
    november = api(e, "post", BATCH + "/preview", {**selection, "period_month": month})
    assert november["applicable_invoices"] == 0
    assert "mes posterior" in november["rows"][0]["lines"][0]["reason"]

    preview = api(e, "post", BATCH + "/preview", selection)
    assert [row["id"] for row in preview["rows"]] == [older["id"], mxn["id"], newer["id"]]
    assert preview["applicable_invoices"] == 2
    first, missing_fx, second = [row["lines"][0] for row in preview["rows"]]
    assert len(preview["rows"][0]["lines"]) == 1
    assert Decimal(first["to_apply"]) == Decimal("942.5295")
    assert first["provisions"][0]["provision_id"] == main_provision["id"]
    assert missing_fx["reason"].startswith("Falta el tipo de cambio")
    assert Decimal(second["to_apply"]) == Decimal("291.4705")
    assert Decimal(second["pending_after"]) == Decimal("651.0590")
    assert second["reason"].startswith("Saldo insuficiente")
    assert api(e, "get", f"/report?month={december}")["movements"] == []
    assert api(e, "post", BATCH + "/preview", selection) == preview

    api(e, "post", BATCH, {**selection, "preview_token": "0" * 64}, expected=409)
    assert api(e, "get", f"/report?month={december}")["movements"] == []
    command = {**selection, "preview_token": preview["preview_token"]}
    applied = api(e, "post", BATCH, command)
    assert applied["rows"] == preview["rows"]
    api(e, "post", BATCH, command, expected=409)
    assert len(api(e, "get", f"/report?month={december}")["movements"]) == 2
    saved = {row["id"]: row for row in api(e, "get", f"/invoices?month={month}")["items"]}
    assert Decimal(saved[older["id"]]["pending_amount"]) == Decimal("100")
    assert Decimal(saved[newer["id"]]["pending_amount"]) == Decimal("651.0590")
    assert Decimal(saved[mxn["id"]]["applied_amount"]) == 0
