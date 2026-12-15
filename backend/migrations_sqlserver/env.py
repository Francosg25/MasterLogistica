from alembic import context
from sqlalchemy.engine import make_url

from app.config import MigrationSettings
from app.db import build_server_engine
from app.locking import lock_transaction

config = context.config
settings = config.attributes.get("migration_settings") or MigrationSettings()
url = (settings.migration_database_url or settings.database_url).get_secret_value()
if make_url(url).get_backend_name() != "mssql":
    raise ValueError("The SQL Server migration history requires mssql+pyodbc")

if context.is_offline_mode():
    context.configure(url=url, version_table_schema="dbo", literal_binds=True)
    with context.begin_transaction():
        context.run_migrations()
else:
    engine = build_server_engine(url, timeout=10)
    try:
        with engine.begin() as connection:
            lock_transaction(connection, 638917241)
            context.configure(
                connection=connection, version_table_schema="dbo", transactional_ddl=True
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()
