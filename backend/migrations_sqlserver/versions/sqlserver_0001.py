"""Initial SQL Server schema and restricted API permissions."""

from pathlib import Path

from alembic import op

revision = "sqlserver_0001"
down_revision = None
branch_labels = None
depends_on = None

# These tables have different write permissions. Financial history is append-only.
EDITABLE = (
    "accounting_periods",
    "invoices",
    "master_pending_workbooks",
    "provisions",
    "reference_counters",
    "shipments",
    "suppliers",
    "users",
)
APPEND_ONLY = (
    "invoice_line_identifiers",
    "invoice_lines",
    "reconciliation_allocations",
    "reconciliation_logs",
    "shipment_identifiers",
)
READ_ONLY = ("alembic_version", "provision_periods")


def upgrade():
    op.execute(
        """
        IF DB_NAME() IN ('master', 'msdb', 'model', 'tempdb')
            THROW 51002, 'Use a dedicated MasterLogistica database.', 1;
        IF DATABASE_PRINCIPAL_ID(N'masterlogistica_app') IS NULL
            THROW 51002, 'Run the SQL Server database setup before applying migrations.', 1;
        """
    )
    for batch in Path(__file__).with_suffix(".sql").read_text(encoding="utf-8").split("\nGO\n"):
        op.execute(batch.strip())
    for tables, access in (
        (EDITABLE, "SELECT, INSERT, UPDATE"),
        (APPEND_ONLY, "SELECT, INSERT"),
        (READ_ONLY, "SELECT"),
    ):
        for table in tables:
            op.execute(f"GRANT {access} ON OBJECT::dbo.{table} TO [masterlogistica_app]")


def downgrade():
    raise RuntimeError("Restore the verified SQL Server backup to roll back the initial schema")
