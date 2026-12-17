"""Add account numbers without changing booked invoice lines."""

import sqlalchemy as sa
from alembic import op

revision = "0013_invoice_line_accounts"
down_revision = "0012_master_pending_workbooks"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "invoice_line_accounts",
        sa.Column(
            "invoice_line_id",
            sa.Uuid(),
            sa.ForeignKey("invoice_lines.id", ondelete="RESTRICT"),
            primary_key=True,
        ),
        sa.Column("account_code", sa.Unicode(40), nullable=False),
    )
    op.create_index(
        "ix_invoice_line_accounts_account_code", "invoice_line_accounts", ["account_code"]
    )
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'masterlogistica_app') THEN
            GRANT SELECT, INSERT ON public.invoice_line_accounts TO masterlogistica_app;
        END IF;
    END $$""")


def downgrade():
    op.drop_table("invoice_line_accounts")
