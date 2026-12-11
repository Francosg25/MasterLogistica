"""Document supplier payments independently from accrual reconciliation."""

import sqlalchemy as sa
from alembic import op

revision = "0013_invoice_payments"
down_revision = "0012_master_pending_workbooks"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "invoice_payments",
        sa.Column(
            "invoice_id",
            sa.Uuid(),
            sa.ForeignKey("invoices.id", ondelete="RESTRICT"),
            primary_key=True,
        ),
        sa.Column("as_of", sa.Date(), primary_key=True),
        sa.Column("paid_amount", sa.Numeric(18, 4), nullable=False),
        sa.Column("evidence", sa.String(200), nullable=False),
        sa.Column(
            "actor_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("row_version", sa.Integer(), server_default="1", nullable=False),
        sa.CheckConstraint(
            "paid_amount <> 'NaN'::numeric AND paid_amount >= 0", name="ck_invoice_payment_amount"
        ),
        sa.CheckConstraint("length(btrim(evidence)) > 0", name="ck_invoice_payment_evidence"),
    )
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'masterlogistica_app') THEN
            GRANT SELECT, INSERT, UPDATE ON public.invoice_payments TO masterlogistica_app;
        END IF;
    END $$""")


def downgrade():
    op.drop_table("invoice_payments")
