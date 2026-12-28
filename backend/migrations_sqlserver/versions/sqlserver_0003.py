"""Store reviewed tariffs and non-binding offers in versioned JSON snapshots."""

from alembic import op

revision = "sqlserver_0003"
down_revision = "sqlserver_0002"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""CREATE TABLE dbo.simulation_catalogs (
        revision int NOT NULL PRIMARY KEY,
        saved_by uniqueidentifier NOT NULL REFERENCES dbo.users(id),
        saved_at datetimeoffset NOT NULL DEFAULT SYSDATETIMEOFFSET(),
        data nvarchar(max) NOT NULL CHECK (ISJSON(data) = 1)
    )""")
    op.execute("GRANT SELECT, INSERT ON OBJECT::dbo.simulation_catalogs TO [masterlogistica_app]")


def downgrade():
    op.drop_table("simulation_catalogs")
