"""Tests against disposable PostgreSQL. Never point these variables at an operational database."""

import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.cli import bootstrap_admin
from app.main import create_app
from app.models import (
    AccountingPeriod,
    Base,
    ReferenceCounter,
    Shipment,
    Supplier,
    User,
)
from app.references import generate_reference
from tests.conftest import TENANT_ID

pytestmark = pytest.mark.integration


@pytest.fixture(scope="session")
def database():
    runtime_url, admin_url = (
        os.environ.get("TEST_DATABASE_URL"),
        os.environ.get("TEST_ADMIN_DATABASE_URL"),
    )
    if not runtime_url or not admin_url:
        if os.environ.get("CI") == "true":
            pytest.fail("CI must configure the disposable PostgreSQL test database")
        pytest.skip(
            "Set TEST_DATABASE_URL and TEST_ADMIN_DATABASE_URL for isolated PostgreSQL integration tests"
        )
    runtime, admin = make_url(runtime_url), make_url(admin_url)
    if not runtime.database or not runtime.database.endswith("_test"):
        pytest.fail("Destructive test setup requires a database name ending in _test")
    if (runtime.database, runtime.host, runtime.port) != (admin.database, admin.host, admin.port):
        pytest.fail("Runtime and admin test connections must target the same database")
    if runtime.username != "masterlogistica_app" or admin.username == "masterlogistica_app":
        pytest.fail("Tests require separate restricted runtime and migration roles")
    admin_engine = create_engine(admin_url, hide_parameters=True)
    with admin_engine.begin() as connection:
        connection.execute(text("DROP SCHEMA public CASCADE"))
        connection.execute(text("CREATE SCHEMA public"))
        connection.execute(text("REVOKE CREATE ON SCHEMA public FROM PUBLIC"))
    env = {
        **os.environ,
        "APP_ENV": "test",
        "DATABASE_URL": runtime_url,
        "MIGRATION_DATABASE_URL": admin_url,
    }
    subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=Path(__file__).resolve().parents[1],
        env=env,
        check=True,
        capture_output=True,
    )
    runtime_engine = create_engine(runtime_url, hide_parameters=True)
    yield admin_engine, runtime_engine, env
    runtime_engine.dispose()
    admin_engine.dispose()


@pytest.fixture
def environment(database, settings, rsa_key, token_factory):
    admin_engine, runtime_engine, _ = database
    tables = ", ".join('"' + name + '"' for name in Base.metadata.tables)
    with admin_engine.begin() as connection:
        connection.execute(text(f"TRUNCATE {tables} CASCADE"))
    rows = {}
    with Session(admin_engine) as session, session.begin():
        for name, role, code in [
            ("one", "OPERATOR", 1),
            ("two", "OPERATOR", 2),
            ("finance", "FINANCE", 3),
            ("manager", "MANAGER", None),
            ("admin", "SUPER_ADMIN", 4),
        ]:
            row = User(
                id=uuid4(),
                entra_tenant_id=TENANT_ID,
                entra_object_id=uuid4(),
                email=f"{name}@example.com",
                display_name=name,
                role=role,
                analyst_code=code,
                is_active=True,
            )
            session.add(row)
            session.flush()
            rows[name] = {"id": row.id, "oid": row.entra_object_id, "code": code}
            if code is not None:
                session.add(
                    ReferenceCounter(owner_id=row.id, last_value=1615 if name == "one" else 0)
                )
        supplier = Supplier(code="TEST", legal_name="Example Test Carrier")
        session.add(supplier)
        session.add(AccountingPeriod(period_month=date(2026, 10, 1), status="OPEN"))
        session.flush()
        supplier_id = supplier.id
    app = create_app(settings, lambda token: rsa_key.public_key())
    with TestClient(app) as client:

        def headers(name, **changes):
            return {"Authorization": "Bearer " + token_factory(rows[name]["oid"], changes=changes)}

        yield {
            "client": client,
            "headers": headers,
            "users": rows,
            "supplier_id": supplier_id,
            "admin_engine": admin_engine,
            "runtime_engine": runtime_engine,
            "app": app,
        }


def shipment_payload(**changes):
    return {
        "company_code": "JE_MX",
        "process_code": "RM",
        "operation_code": "LI",
        "reference_year": 2026,
        "business_unit": "M23",
        "department_code": "MAT",
        **changes,
    }


def create_shipment(e, name="one", **changes):
    response = e["client"].post(
        "/api/v1/shipments", headers=e["headers"](name), json=shipment_payload(**changes)
    )
    assert response.status_code == 201, response.text
    return response.json()


def create_provision(e, shipment, name="one", **changes):
    data = {
        "shipment_id": shipment["id"],
        "supplier_id": str(e["supplier_id"]),
        "charge_code": "FREIGHT",
        "month_accrued": "2026-10-01",
        "amount": "100.1200",
        "extra_charges": "5.0000",
        "currency": "USD",
        **changes,
    }
    response = e["client"].post("/api/v1/provisions", headers=e["headers"](name), json=data)
    assert response.status_code == 201, response.text
    return response.json()


def test_migrations_up_down_and_no_model_drift(database):
    _, _, env = database
    cwd = Path(__file__).resolve().parents[1]
    for args in [("check",), ("downgrade", "base"), ("upgrade", "head"), ("check",)]:
        result = subprocess.run(
            [sys.executable, "-m", "alembic", *args],
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stdout + result.stderr


def test_real_postgresql_readiness(environment):
    assert environment["client"].get("/health/ready").status_code == 200


def test_owner_isolation_lists_detail_and_mutations(environment):
    e = environment
    one, two = create_shipment(e), create_shipment(e, "two", operation_code="AI")
    assert one["reference_normalized"] == "RM1-1616LI26-M23-MAT"
    assert one["owner_id"] == str(e["users"]["one"]["id"])
    assert two["transport_mode"] == "AIR"
    for name, total in [("one", 1), ("two", 1), ("finance", 0), ("manager", 2), ("admin", 2)]:
        response = e["client"].get("/api/v1/shipments", headers=e["headers"](name))
        assert response.status_code == 200 and response.json()["total"] == total
    path = "/api/v1/shipments/" + two["id"]
    for method, suffix, body in [
        ("GET", "", None),
        ("PATCH", "", {"expected_version": 1, "comments": "cross owner"}),
        ("GET", "/identifiers", None),
        ("GET", "/cell-history?field=origin", None),
        ("POST", "/identifiers", {"kind": "BL", "raw_value": "123"}),
    ]:
        assert (
            e["client"]
            .request(method, path + suffix, headers=e["headers"]("one"), json=body)
            .status_code
            == 404
        )
    assert (
        e["client"]
        .post(
            "/api/v1/shipments",
            headers=e["headers"]("one"),
            json=shipment_payload(owner_id=two["owner_id"]),
        )
        .status_code
        == 403
    )
    assert (
        e["client"]
        .post("/api/v1/shipments", headers=e["headers"]("manager"), json=shipment_payload())
        .status_code
        == 403
    )
    assert (
        e["client"]
        .patch(
            path, headers=e["headers"]("manager"), json={"expected_version": 1, "comments": "edit"}
        )
        .status_code
        == 403
    )


def test_roles_claims_and_email_cannot_elevate_local_user(environment, token_factory):
    e = environment
    forged = e["headers"]("one", roles=["SUPER_ADMIN"], preferred_username="admin@example.com")
    assert e["client"].get("/api/v1/users", headers=forged).status_code == 403
    unknown = {
        "Authorization": "Bearer "
        + token_factory(uuid4(), changes={"preferred_username": "admin@example.com"})
    }
    assert e["client"].get("/api/v1/auth/me", headers=unknown).status_code == 403
    with e["admin_engine"].begin() as connection:
        connection.execute(
            text("UPDATE users SET is_active = false WHERE id = :id"),
            {"id": e["users"]["one"]["id"]},
        )
    assert e["client"].get("/api/v1/auth/me", headers=e["headers"]("one")).status_code == 403


def test_stale_version_and_invalid_or_server_managed_fields(environment):
    e = environment
    row = create_shipment(e)
    path = "/api/v1/shipments/" + row["id"]
    update = e["client"].patch(
        path, headers=e["headers"]("one"), json={"expected_version": 1, "status": "IN_TRANSIT"}
    )
    assert update.status_code == 200 and update.json()["row_version"] == 2
    assert (
        e["client"]
        .patch(path, headers=e["headers"]("one"), json={"expected_version": 1, "comments": "stale"})
        .status_code
        == 409
    )
    # Historical operation labels are allowed, up to the system's 100-character limit.
    for key, value in [
        ("owner_id", str(e["users"]["two"]["id"])),
        ("reference_normalized", "change"),
        ("process_code", "change"),
        ("operation_code", "x" * 101),
        ("business_unit", "change"),
    ]:
        response = e["client"].patch(
            path, headers=e["headers"]("one"), json={"expected_version": 2, key: value}
        )
        assert response.status_code == 422


def test_reference_bu_operation_and_company_are_editable_with_restricted_runtime_role(environment):
    e = environment
    row = create_shipment(e)
    response = e["client"].patch(
        "/api/v1/shipments/" + row["id"],
        headers=e["headers"]("one"),
        json={
            "expected_version": 1,
            "reference_raw": "RM1-1642SI26-M46-FIX",
            "business_unit": "M46",
            "operation_code": "SI",
            "company_code": "MXT",
        },
    )
    assert response.status_code == 200, response.text
    updated = response.json()
    assert updated["id"] == row["id"] and updated["row_version"] == 2
    assert updated["business_unit"] == "M46" and updated["company_code"] == "MXT"
    assert (
        updated["transport_mode"] == "SEA"
        and updated["reference_normalized"] == "RM1-1642SI26-M46-FIX"
    )
    assert create_shipment(e)["reference_sequence"] == 1643


def test_dmr_pfa_aliases_do_not_change_base(environment):
    e = environment
    row = create_shipment(e)
    path = "/api/v1/shipments/" + row["id"]
    for version, changes in [
        (1, {"damaged_material": True}),
        (2, {"expedited_status": "PENDING"}),
        (3, {"expedited_status": "APPROVED", "pfa_approval_code": "CS1280"}),
    ]:
        response = e["client"].patch(
            path, headers=e["headers"]("one"), json={"expected_version": version, **changes}
        )
        assert response.status_code == 200, response.text
        assert response.json()["reference_normalized"] == row["reference_normalized"]
    aliases = e["client"].get(path + "/identifiers", headers=e["headers"]("one")).json()
    assert {r["normalized_value"] for r in aliases} == {
        row["reference_normalized"] + suffix for suffix in ["", ".DMR", ".PFA", ".CS1280"]
    }


def test_shared_bl_does_not_merge_shipments(environment):
    e = environment
    for name in ["one", "two"]:
        row = create_shipment(e, name)
        response = e["client"].post(
            "/api/v1/shipments/" + row["id"] + "/identifiers",
            headers=e["headers"](name),
            json={"kind": "BL", "raw_value": "001-234"},
        )
        assert response.status_code == 201 and response.json()["normalized_value"] == "001234"


def test_provisions_draft_precision_and_owner_isolation(environment):
    e = environment
    row = create_provision(e, create_shipment(e))
    assert row["status"] == "DRAFT" and Decimal(row["total_amount"]) == Decimal("105.12")
    path = "/api/v1/provisions/" + row["id"]
    assert e["client"].get(path, headers=e["headers"]("two")).status_code == 404
    assert (
        e["client"]
        .patch(path, headers=e["headers"]("two"), json={"expected_version": 1, "amount": "1"})
        .status_code
        == 404
    )
    assert e["client"].get("/api/v1/provisions", headers=e["headers"]("two")).json()["total"] == 0
    for key, value in [
        ("status", "OPEN"),
        ("month_accrued", "2026-11-01"),
        ("approved_by_id", str(uuid4())),
    ]:
        assert (
            e["client"]
            .patch(path, headers=e["headers"]("one"), json={"expected_version": 1, key: value})
            .status_code
            == 422
        )
    update = e["client"].patch(
        path, headers=e["headers"]("one"), json={"expected_version": 1, "amount": "99.9999"}
    )
    assert update.status_code == 200 and Decimal(update.json()["total_amount"]) == Decimal(
        "104.9999"
    )
    assert (
        e["client"]
        .patch(path, headers=e["headers"]("one"), json={"expected_version": 1, "amount": "1"})
        .status_code
        == 409
    )


def test_closed_period_blocks_provision_writes(environment):
    e = environment
    shipment = create_shipment(e)
    provision = create_provision(e, shipment)
    with e["admin_engine"].begin() as connection:
        connection.execute(
            text(
                "UPDATE accounting_periods SET status = 'CLOSING', cutoff_at = now() WHERE period_month = '2026-10-01'"
            )
        )
    response = e["client"].patch(
        "/api/v1/provisions/" + provision["id"],
        headers=e["headers"]("one"),
        json={"expected_version": 1, "amount": "1"},
    )
    assert response.status_code == 409
    data = {
        "shipment_id": shipment["id"],
        "supplier_id": str(e["supplier_id"]),
        "charge_code": "STORAGE",
        "month_accrued": "2026-10-01",
    }
    assert (
        e["client"].post("/api/v1/provisions", headers=e["headers"]("one"), json=data).status_code
        == 409
    )


def test_admin_user_provisioning_and_last_admin_guard(environment):
    e = environment
    data = {
        "entra_object_id": str(uuid4()),
        "email": "new@example.com",
        "display_name": "New Operator",
        "analyst_code": 5,
        "last_reference_sequence": 100,
    }
    response = e["client"].post("/api/v1/users", headers=e["headers"]("admin"), json=data)
    assert response.status_code == 201, response.text
    assert (
        e["client"].post("/api/v1/users", headers=e["headers"]("admin"), json=data).status_code
        == 409
    )
    path = "/api/v1/users/" + str(e["users"]["admin"]["id"])
    assert (
        e["client"]
        .patch(
            path, headers=e["headers"]("admin"), json={"expected_version": 1, "role": "OPERATOR"}
        )
        .status_code
        == 409
    )
    assert (
        e["client"]
        .patch(
            path, headers=e["headers"]("admin"), json={"expected_version": 1, "is_active": False}
        )
        .status_code
        == 409
    )


def test_audit_is_scoped_and_immutable_even_for_migration_role(environment):
    e = environment
    one = create_shipment(e)
    create_shipment(e, "two")
    logs = e["client"].get("/api/v1/audit", headers=e["headers"]("one")).json()
    assert logs["total"] == 1 and logs["items"][0]["shipment_id"] == one["id"]
    event_id = logs["items"][0]["id"]
    for statement in [
        "UPDATE reconciliation_logs SET event_type = 'TAMPERED' WHERE id = :id",
        "DELETE FROM reconciliation_logs WHERE id = :id",
    ]:
        with pytest.raises(DBAPIError):
            with e["admin_engine"].begin() as connection:
                connection.execute(text(statement), {"id": event_id})


def test_runtime_role_can_record_invoices_but_cannot_rewrite_the_ledger(environment):
    with environment["runtime_engine"].connect() as connection:
        for table, privilege, expected in [
            ("shipments", "SELECT", True),
            ("shipments", "INSERT", True),
            ("shipments", "DELETE", False),
            ("reconciliation_logs", "INSERT", True),
            ("reconciliation_logs", "UPDATE", False),
            ("reconciliation_logs", "TRUNCATE", False),
            # Migration 0004 permits invoicing and append-only reconciliation.
            ("invoices", "INSERT", True),
            ("invoices", "UPDATE", True),
            ("invoices", "DELETE", False),
            ("reconciliation_allocations", "INSERT", True),
            ("reconciliation_allocations", "UPDATE", False),
            ("reconciliation_allocations", "DELETE", False),
            ("reconciliation_allocations", "TRUNCATE", False),
            ("provision_periods", "INSERT", False),
            ("alembic_version", "UPDATE", False),
        ]:
            assert (
                connection.scalar(
                    text("SELECT has_table_privilege(current_user, :table, :privilege)"),
                    {"table": table, "privilege": privilege},
                )
                is expected
            )


def test_reference_counter_concurrency_and_rollback(environment):
    e = environment
    owner_id = e["users"]["one"]["id"]

    def generate(commit=True):
        with Session(e["runtime_engine"]) as session:
            user = session.get(User, owner_id)
            reference, sequence = generate_reference(
                session,
                user,
                process="RM",
                operation="LI",
                year=2026,
                business_unit="M23",
                department="MAT",
                business_units=e["app"].state.settings.business_units,
            )
            if commit:
                session.commit()
            else:
                session.rollback()
            return reference, sequence

    rolled = generate(False)
    next_row = generate()
    assert rolled == next_row
    with ThreadPoolExecutor(max_workers=6) as pool:
        rows = list(pool.map(lambda i: generate(), range(12)))
    assert len({row[0] for row in rows}) == 12
    assert sorted(row[1] for row in rows) == list(range(1617, 1629))


def test_audit_failure_rolls_back_operation_and_counter(environment):
    e = environment
    with e["admin_engine"].begin() as connection:
        connection.execute(
            text(
                "CREATE FUNCTION test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$"
            )
        )
        connection.execute(
            text(
                "CREATE TRIGGER test_audit_failure BEFORE INSERT ON reconciliation_logs FOR EACH ROW EXECUTE FUNCTION test_reject_audit()"
            )
        )
    try:
        response = e["client"].post(
            "/api/v1/shipments", headers=e["headers"]("one"), json=shipment_payload()
        )
        assert response.status_code == 503
        with e["admin_engine"].connect() as connection:
            assert connection.scalar(select(func.count()).select_from(Shipment)) == 0
            assert (
                connection.scalar(
                    select(ReferenceCounter.last_value).where(
                        ReferenceCounter.owner_id == e["users"]["one"]["id"]
                    )
                )
                == 1615
            )
    finally:
        with e["admin_engine"].begin() as connection:
            connection.execute(text("DROP TRIGGER test_audit_failure ON reconciliation_logs"))
            connection.execute(text("DROP FUNCTION test_reject_audit()"))


def test_bootstrap_refuses_restricted_role_and_existing_admin(environment, settings):
    with pytest.raises(ValueError, match="separate migration"):
        bootstrap_admin(settings, uuid4(), "bootstrap@example.com", "Bootstrap")
    admin_settings = settings.model_copy(
        update={
            "migration_database_url": settings.database_url.__class__(
                os.environ["TEST_ADMIN_DATABASE_URL"]
            )
        }
    )
    with pytest.raises(ValueError, match="already exists"):
        bootstrap_admin(admin_settings, uuid4(), "bootstrap@example.com", "Bootstrap")


def test_filtered_summary_uses_owner_scope_and_all_matching_rows(environment):
    e = environment
    create_shipment(
        e,
        "one",
        operation_code="R1",
        process_code="AF",
        status="CUSTOMS",
        ship_date="2026-10-01",
        sender="Example 100% supplier",
    )
    create_shipment(e, "one", operation_code="LI", status="IN_TRANSIT", ship_date="2026-10-02")
    create_shipment(
        e, "two", operation_code="R1", process_code="AF", status="CUSTOMS", ship_date="2026-10-01"
    )
    client = e["client"]
    for role, expected in [("one", 1), ("two", 1), ("manager", 2)]:
        query = {
            "operation_code": "R1",
            "ship_date_from": "2026-10-01",
            "ship_date_to": "2026-10-01",
        }
        response = client.get(
            "/api/v1/shipments", headers=e["headers"](role), params={**query, "limit": 1}
        )
        summary = client.get("/api/v1/shipments/summary", headers=e["headers"](role), params=query)
        assert response.status_code == summary.status_code == 200
        assert response.json()["total"] == summary.json()["total"] == expected
        assert summary.json()["by_status"] == {"CUSTOMS": expected}
    # Supplying another owner's ID cannot remove the server-side owner condition.
    query = {"owner_id": str(e["users"]["two"]["id"])}
    assert (
        client.get("/api/v1/shipments/summary", headers=e["headers"]("one"), params=query).json()[
            "total"
        ]
        == 0
    )
    # Search wildcard characters are literal; they cannot match every row.
    assert (
        client.get("/api/v1/shipments", headers=e["headers"]("manager"), params={"q": "%"}).json()[
            "total"
        ]
        == 1
    )
    assert (
        client.get(
            "/api/v1/shipments",
            headers=e["headers"]("one"),
            params={"ship_date_from": "2026-10-02", "ship_date_to": "2026-10-01"},
        ).status_code
        == 422
    )


def test_document_search_does_not_duplicate_shipments_or_expose_other_owners(environment):
    e = environment
    row = create_shipment(e)
    for value in ["EXAMPLE-123-A", "EXAMPLE-123-B"]:
        response = e["client"].post(
            f"/api/v1/shipments/{row['id']}/identifiers",
            headers=e["headers"]("one"),
            json={"kind": "BL", "raw_value": value},
        )
        assert response.status_code == 201
    for role, expected in [("one", 1), ("two", 0), ("manager", 1)]:
        response = e["client"].get(
            "/api/v1/shipments", headers=e["headers"](role), params={"q": "EXAMPLE-123"}
        )
        assert response.status_code == 200
        assert response.json()["total"] == expected
    owners = e["client"].get("/api/v1/masters/owners", headers=e["headers"]("one")).json()
    assert owners == [
        {
            "id": str(e["users"]["one"]["id"]),
            "display_name": "one",
            "analyst_code": 1,
            "layout_code": "MAG",
        }
    ]


def test_individual_master_endpoints_never_mix_owners_or_operations(environment):
    e = environment
    expected = create_shipment(e, "one", operation_code="SI")
    create_shipment(e, "one", operation_code="AI")
    create_shipment(e, "two", operation_code="SI")
    query = {"owner_id": str(e["users"]["one"]["id"]), "operation_code": "SI"}
    for name in ["one", "manager", "admin"]:
        response = e["client"].get(
            "/api/v1/masters/shipments", headers=e["headers"](name), params=query
        )
        assert response.status_code == 200
        assert [row["id"] for row in response.json()["items"]] == [expected["id"]]
        summary = e["client"].get(
            "/api/v1/masters/summary", headers=e["headers"](name), params=query
        )
        assert summary.json()["total"] == 1
    assert (
        e["client"]
        .get("/api/v1/masters/shipments", headers=e["headers"]("two"), params=query)
        .status_code
        == 403
    )


def test_manual_master_values_preserve_links_and_audit(environment):
    from tests.master_cases import assert_manual_master_capture

    assert_manual_master_capture(environment)


def test_master_specific_columns_persist_on_native_postgresql(environment):
    e = environment
    row = create_shipment(
        e, master_data={"claim_report": "SYNTHETIC-REPORT", "claim_amount": "25 USD"}
    )
    path = "/api/v1/shipments/" + row["id"]
    response = e["client"].patch(
        path,
        headers=e["headers"]("one"),
        json={
            "expected_version": row["row_version"],
            "master_data": {"claim_user": "Prueba daño"},
        },
    )
    assert response.status_code == 200, response.text
    expected = {**row["master_data"], "claim_user": "Prueba daño"}
    assert response.json()["master_data"] == expected
    assert e["client"].get(path, headers=e["headers"]("one")).json()["master_data"] == expected
    assert e["client"].get(path, headers=e["headers"]("two")).status_code == 404
    result = e["client"].get(
        "/api/v1/masters/shipments", headers=e["headers"]("one"), params={"q": "daño"}
    )
    assert [r["id"] for r in result.json()["items"]] == [row["id"]]


def test_optional_department_and_literal_historical_keys_on_native_postgresql(environment):
    e = environment
    row = create_shipment(e, department_code=None)
    assert row["department_code"] is None and row["reference_raw"].endswith("-M23")
    path = "/api/v1/shipments/" + row["id"]
    response = e["client"].patch(
        path,
        headers=e["headers"]("one"),
        json={
            "expected_version": row["row_version"],
            "department_code": "MAT",
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["reference_raw"] == row["reference_raw"]
    assert response.json()["reference_normalized"] == row["reference_normalized"]
    reserved = row["reference_sequence"] + 25
    manual = create_shipment(e, reference_raw=f"RM1-{reserved}LI26-M23", department_code=None)
    assert manual["reference_normalized"] == f"RM1-{reserved}LI26-M23"
    assert create_shipment(e, department_code=None)["reference_sequence"] == reserved + 1


def test_native_code_alignment_preserves_account_ids_roles_and_references(environment):
    import importlib

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    e = environment
    shipment = create_shipment(e)
    create_provision(e, shipment)
    names = {"one": "DENI", "two": "MAG", "finance": "NAT", "admin": "ANDREA"}
    with Session(e["admin_engine"]) as session, session.begin():
        for key, name in names.items():
            session.get(User, e["users"][key]["id"]).display_name = name
        session.add(
            User(
                id=uuid4(),
                entra_tenant_id=TENANT_ID,
                entra_object_id=uuid4(),
                email="alexa-test@example.com",
                display_name="ALEXA",
                role="OPERATOR",
                analyst_code=5,
            )
        )
    with e["admin_engine"].begin() as connection:
        users_before = connection.execute(
            text("SELECT id, display_name, role, row_version FROM users ORDER BY id")
        ).all()
        references_before = connection.execute(
            text(
                "SELECT id, owner_id, reference_raw, reference_normalized, normalization_version, row_version FROM shipments ORDER BY id"
            )
        ).all()
        logs_before = connection.execute(
            text(
                "SELECT id, actor_user_id, shipment_id, provision_id FROM reconciliation_logs ORDER BY id"
            )
        ).all()
        migration = importlib.import_module("migrations.versions.0009_optional_department")
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        users_after = connection.execute(
            text("SELECT id, display_name, role, row_version FROM users ORDER BY id")
        ).all()
        assert [(r.id, r.display_name, r.role) for r in users_before] == [
            (r.id, r.display_name, r.role) for r in users_after
        ]
        codes = dict(connection.execute(text("SELECT display_name, analyst_code FROM users")).all())
        assert {name: codes[name] for name in names.values()} == {
            "DENI": 3,
            "MAG": 1,
            "NAT": 5,
            "ANDREA": 4,
        }
        assert codes["ALEXA"] == 2
        assert (
            connection.execute(
                text(
                    "SELECT id, owner_id, reference_raw, reference_normalized, normalization_version, row_version FROM shipments ORDER BY id"
                )
            ).all()
            == references_before
        )
        assert (
            connection.execute(
                text(
                    "SELECT id, actor_user_id, shipment_id, provision_id FROM reconciliation_logs ORDER BY id"
                )
            ).all()
            == logs_before
        )
    assert (
        e["client"].get("/api/v1/shipments/" + shipment["id"], headers=e["headers"]("one")).json()
        == shipment
    )
    assert create_shipment(e, department_code=None)["reference_raw"].startswith("RM3-")


def test_automatic_sec_and_upgrade_preserve_links_on_native_postgresql(environment):
    import importlib

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    e = environment
    first = create_shipment(e, reference_raw="SYNTHETIC-MANUAL-SEC")
    second = create_shipment(e)
    assert first["master_data"]["sec"] == "1616"
    assert second["master_data"]["sec"] == "1617"
    provision = create_provision(e, first)
    with e["admin_engine"].begin() as connection:
        before = connection.execute(
            text("SELECT id, reference_raw, reference_normalized FROM shipments ORDER BY id")
        ).all()
        audit = connection.scalar(text("SELECT count(*) FROM reconciliation_logs"))
        connection.execute(
            text(
                "UPDATE shipments SET master_data = '{}'::jsonb, reference_sequence = NULL WHERE id = :id"
            ),
            {"id": first["id"]},
        )
        migration = importlib.import_module("migrations.versions.0010_automatic_sec")
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        assert (
            connection.execute(
                text("SELECT id, reference_raw, reference_normalized FROM shipments ORDER BY id")
            ).all()
            == before
        )
        assert connection.scalar(text("SELECT count(*) FROM reconciliation_logs")) == audit
        assert (
            connection.scalar(
                text("SELECT shipment_id::text FROM provisions WHERE id = :id"),
                {"id": provision["id"]},
            )
            == first["id"]
        )
    fetched = (
        e["client"].get("/api/v1/shipments/" + first["id"], headers=e["headers"]("one")).json()
    )
    assert fetched["master_data"]["sec"] == "1618"
    assert fetched["row_version"] == first["row_version"] + 1
    assert create_shipment(e)["master_data"]["sec"] == "1619"
