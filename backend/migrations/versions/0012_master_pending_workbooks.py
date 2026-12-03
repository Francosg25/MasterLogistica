"""Keep workbook rows that require review with their master."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0012_master_pending_workbooks"
down_revision = "0011_reference_families"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "master_pending_workbooks",
        sa.Column(
            "owner_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT"), primary_key=True
        ),
        sa.Column("source_key", sa.String(64), primary_key=True),
        sa.Column("row_count", sa.Integer(), nullable=False),
        sa.Column("snapshot", postgresql.JSONB(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("row_version", sa.Integer(), server_default="1", nullable=False),
    )
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'masterlogistica_app') THEN
            GRANT SELECT, INSERT, UPDATE ON public.master_pending_workbooks TO masterlogistica_app;
        END IF;
    END $$""")


def downgrade():
    op.drop_table("master_pending_workbooks")
