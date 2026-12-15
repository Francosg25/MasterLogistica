"""Use the database's transaction locks for counters and financial writes."""

from sqlalchemy import text


def lock_rows(statement, model, *, read=False, of=None):
    hints = "WITH (HOLDLOCK)" if read else "WITH (UPDLOCK, HOLDLOCK)"
    return statement.with_for_update(read=read, of=of).with_hint(model, hints, dialect_name="mssql")


def lock_transaction(executor, key):
    """Serialize work by key until commit or rollback."""
    if executor.dialect.name == "postgresql":
        executor.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": key})
    elif executor.dialect.name == "mssql":
        executor.execute(
            text(
                """
                IF @@TRANCOUNT = 0 BEGIN TRANSACTION;
                DECLARE @result int;
                EXEC @result = sys.sp_getapplock
                    @Resource = :name, @LockMode = 'Exclusive',
                    @LockOwner = 'Transaction', @LockTimeout = 10000;
                IF @result < 0
                    THROW 51000, 'MasterLogistica could not acquire its transaction lock.', 1;
                """
            ),
            {"name": f"MasterLogistica:{key}"},
        ).close()
