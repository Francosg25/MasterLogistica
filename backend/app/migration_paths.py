from pathlib import Path

from alembic.script import ScriptDirectory
from sqlalchemy import text

BACKEND = Path(__file__).resolve().parents[1]


def migration_path(dialect):
    return BACKEND / ("migrations_sqlserver" if dialect == "mssql" else "migrations")


def migration_heads(dialect):
    return set(ScriptDirectory(str(migration_path(dialect))).get_heads())


def installed_revisions(connection):
    table = "dbo.alembic_version" if connection.dialect.name == "mssql" else "alembic_version"
    return set(connection.scalars(text(f"SELECT version_num FROM {table}")))
