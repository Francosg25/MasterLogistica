"""Keep tariff revisions separate from booked financial movements."""

from alembic import op

revision = "0014_simulation_catalogs"
down_revision = "0013_invoice_line_accounts"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""CREATE TABLE simulation_catalogs (
        revision integer PRIMARY KEY,
        saved_by uuid NOT NULL REFERENCES users(id),
        saved_at timestamptz NOT NULL DEFAULT now(),
        data jsonb NOT NULL
    )""")
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'masterlogistica_app') THEN
            GRANT SELECT, INSERT ON public.simulation_catalogs TO masterlogistica_app;
        END IF;
    END $$""")


def downgrade():
    op.drop_table("simulation_catalogs")
