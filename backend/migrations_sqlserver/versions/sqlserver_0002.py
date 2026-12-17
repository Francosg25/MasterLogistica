"""Account dimension for booked invoice lines."""

from alembic import op

revision = "sqlserver_0002"
down_revision = "sqlserver_0001"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""CREATE TABLE dbo.invoice_line_accounts (
        invoice_line_id uniqueidentifier NOT NULL PRIMARY KEY
            REFERENCES dbo.invoice_lines(id),
        account_code nvarchar(40) NOT NULL
    )""")
    op.execute(
        "CREATE INDEX ix_invoice_line_accounts_account_code ON dbo.invoice_line_accounts(account_code)"
    )
    op.execute("GRANT SELECT, INSERT ON OBJECT::dbo.invoice_line_accounts TO [masterlogistica_app]")


def downgrade():
    op.drop_table("invoice_line_accounts")
