-- Ejecuta como DBA en la base dedicada. Los dos logins se crean por separado.
-- Con sqlcmd, usa -d para indicar la base y -b para detenerte ante errores.
SET XACT_ABORT ON;

IF DB_NAME() IN ('master', 'model', 'msdb', 'tempdb')
    THROW 51002, 'Selecciona la base dedicada de MasterLogistica.', 1;
IF SUSER_SID(N'masterlogistica_app') IS NULL OR SUSER_SID(N'masterlogistica_migrator') IS NULL
    THROW 51002, 'Crea los dos logins en SQL Server antes de ejecutar este archivo.', 1;

BEGIN TRANSACTION;

IF USER_ID(N'masterlogistica_app') IS NULL
    CREATE USER [masterlogistica_app] FOR LOGIN [masterlogistica_app] WITH DEFAULT_SCHEMA = [dbo];
IF USER_ID(N'masterlogistica_migrator') IS NULL
    CREATE USER [masterlogistica_migrator] FOR LOGIN [masterlogistica_migrator] WITH DEFAULT_SCHEMA = [dbo];

IF EXISTS (
    SELECT 1
    FROM sys.database_principals
    WHERE name IN (N'masterlogistica_app', N'masterlogistica_migrator')
      AND sid <> SUSER_SID(name)
)
    THROW 51002, 'Los usuarios de la base deben estar asociados a los logins previstos.', 1;
IF IS_ROLEMEMBER(N'db_owner', N'masterlogistica_app') = 1
    THROW 51002, 'El usuario de API debe tener permisos restringidos.', 1;

IF IS_ROLEMEMBER(N'db_owner', N'masterlogistica_migrator') = 0
    ALTER ROLE [db_owner] ADD MEMBER [masterlogistica_migrator];

COMMIT TRANSACTION;
