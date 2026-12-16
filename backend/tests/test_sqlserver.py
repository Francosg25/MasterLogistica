"""Exercise the production SQL Server schema with separate database logins."""

import os
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.cli import bootstrap_admin
from app.config import MigrationSettings, Settings
from app.db import build_server_engine
from app.finance import lock_shipments
from app.main import create_app
from app.models import Supplier, User
from app.runtime import check_database, check_pair
from tests.test_analytics import shared_bu_case, split_invoice_case
from tests.test_finance import api, invoice, provision
from tests.test_integration import create_shipment
from tests.test_simple_consolidation import (
    test_consolidates_source_months_in_order_and_reports_historical_status as consolidate_case,
)


@pytest.mark.sqlserver
def test_sqlserver_production_workflows(settings, rsa_key, token_factory):
    api_url = os.getenv("TEST_SQLSERVER_DATABASE_URL")
    migration_url = os.getenv("TEST_SQLSERVER_MIGRATION_DATABASE_URL")
    if not api_url or not migration_url:
        pytest.skip("Supply two SQL Server URLs for a freshly migrated disposable database")
    target = make_url(api_url)
    if target.get_backend_name() != "mssql" or not target.database.endswith("_test"):
        pytest.fail("Use a dedicated SQL Server database whose name ends in _test")
    settings = Settings(_env_file=None, **{**settings.model_dump(), "database_url": api_url})
    migration = MigrationSettings(
        _env_file=None,
        app_env="test",
        database_url=migration_url,
        entra_tenant_id=settings.entra_tenant_id,
    )
    check_pair(settings, migration)
    check_database(migration, migration=True)
    check_database(settings)
    admin_engine = build_server_engine(migration_url)
    app = create_app(settings, lambda _token: rsa_key.public_key())
    try:
        with admin_engine.connect() as connection:
            if connection.scalar(select(User.id).limit(1)) is not None:
                pytest.fail("Use an empty SQL Server test database")
        admin_oid = uuid4()
        admin_id = bootstrap_admin(
            migration, admin_oid, "admin@example.com", "Admin", analyst_code=4
        )
        actors = {"admin": (admin_id, admin_oid)}
        with Session(admin_engine) as db, db.begin():
            for name, role, code in [
                ("one", "OPERATOR", 1),
                ("two", "OPERATOR", 2),
                ("finance", "FINANCE", 3),
                ("manager", "MANAGER", None),
                ("reviewer", "MANAGER", None),
            ]:
                user_id, object_id = uuid4(), uuid4()
                actors[name] = (user_id, object_id)
                db.add(
                    User(
                        id=user_id,
                        entra_object_id=object_id,
                        entra_tenant_id=settings.entra_tenant_id,
                        email=f"{name}@example.com",
                        display_name=name,
                        role=role,
                        analyst_code=code,
                    )
                )
            supplier = Supplier(id=uuid4(), code="TEST", legal_name="Example Test Carrier")
            db.add(supplier)
            supplier_id = supplier.id

        with TestClient(app) as client:

            def headers(name):
                return {"Authorization": f"Bearer {token_factory(actors[name][1])}"}

            env = {
                "client": client,
                "headers": headers,
                "admin_engine": admin_engine,
                "runtime_engine": app.state.engine,
                "supplier_id": supplier_id,
            }
            assert client.get("/health/ready").json() == {"status": "ready"}
            split_invoice_case(env)
            shared_bu_case(env)
            consolidate_case(env)

            # Monthly cutoff, exact decimal values and transactions competing for the same provision.
            shipment = create_shipment(env)
            provision(env, shipment, amount="500.0001", month="2026-12-01")
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [
                    pool.submit(
                        invoice,
                        env,
                        shipment,
                        amount="400.0001",
                        number=f"NATIVE-{i}",
                        month="2026-12-01",
                        issue_date="2026-12-03",
                    )
                    for i in (1, 2)
                ]
                results = [future.result() for future in futures]
            assert sum(Decimal(row["applied_amount"]) for row in results) == Decimal("500.0001")
            assert sum(Decimal(row["pending_amount"]) for row in results) == Decimal("300.0001")

            report = api(env, "get", f"/report?month=2026-12-01&q={shipment['reference_raw']}")
            assert len(report["movements"]) == 2
            assert Decimal(report["totals"][0]["released_amount"]) == Decimal("500.0001")
            assert Decimal(report["pending_invoices"][0]["amount"]) == Decimal("300.0001")
            workbook = client.get(
                "/api/v1/masters/shipments",
                headers=headers("one"),
                params={
                    "owner_id": str(actors["one"][0]),
                    "sheet": "true",
                    "sort_by": "master.sec",
                },
            )
            assert workbook.status_code == 200, workbook.text
            assert any(item["id"] == shipment["id"] for item in workbook.json()["items"])

            # Bulk imports can exceed the SQL Server limit for bound parameters.
            with Session(app.state.engine) as db:
                target_id = UUID(shipment["id"])
                ids = [uuid4() for _ in range(2200)] + [target_id]
                assert [row.id for row in lock_shipments(db, ids)] == [target_id]

            # A denial from SQL Server itself, independent of API permissions.
            with app.state.engine.connect() as connection:
                assert not connection.scalar(
                    text("SELECT HAS_PERMS_BY_NAME('dbo.invoices', 'OBJECT', 'DELETE')")
                )
                for table in ("reconciliation_allocations", "reconciliation_logs"):
                    assert not connection.scalar(
                        text(f"SELECT HAS_PERMS_BY_NAME('dbo.{table}', 'OBJECT', 'UPDATE')")
                    )
            with admin_engine.begin() as connection, pytest.raises(DBAPIError):
                connection.execute(text("UPDATE dbo.reconciliation_logs SET severity = severity"))
    finally:
        admin_engine.dispose()
