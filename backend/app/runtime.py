"""Explicit file-based configuration and management for native Linux deployments."""

from __future__ import annotations

import argparse
import json
import os
import ssl
import stat
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

from alembic import command
from alembic.config import Config
from dotenv import dotenv_values
from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.engine import make_url

from app.config import MigrationSettings, Settings
from app.db import build_server_engine
from app.migration_paths import BACKEND, installed_revisions, migration_heads, migration_path


class ConfigurationError(Exception):
    pass


def load_configuration(path: Path, *, migration=False, development=False):
    """Do not import .env or application settings from the operator's terminal."""
    if not path.is_file():
        raise ConfigurationError("No existe el archivo de configuracion indicado.")
    if os.name != "nt" and stat.S_IMODE(path.stat().st_mode) & 0o007:
        raise ConfigurationError(
            "El archivo de secretos no debe ser accesible para otros usuarios."
        )
    values = dotenv_values(path, encoding="utf-8-sig", interpolate=False)
    model = MigrationSettings if migration else Settings
    known = set(model.model_fields)
    normalized = {key.lower(): value for key, value in values.items() if value is not None}
    unexpected = normalized.keys() - known
    if unexpected:
        raise ConfigurationError("Opciones desconocidas: " + ", ".join(sorted(unexpected)))
    # Blank optional entries should not turn into invalid URLs, UUIDs or CA paths.
    normalized = {key: value for key, value in normalized.items() if value != ""}
    for key in (
        "allowed_origins",
        "allowed_hosts",
        "entra_allowed_client_ids",
        "company_codes",
        "business_units",
        "trusted_proxy_ips",
    ):
        if key in normalized:
            try:
                normalized[key] = json.loads(normalized[key])
            except ValueError:
                raise ConfigurationError(f"JSON invalido en {key.upper()}.") from None
    environment = os.environ.copy()
    try:
        for key in list(os.environ):
            if (
                key.lower() in Settings.model_fields
                or key.lower() in MigrationSettings.model_fields
            ):
                os.environ.pop(key)
        settings = model(_env_file=None, **normalized)
    finally:
        os.environ.clear()
        os.environ.update(environment)
    if not development and settings.app_env != "production":
        raise ConfigurationError("El despliegue Linux requiere APP_ENV=production.")
    url = make_url((settings.migration_database_url or settings.database_url).get_secret_value())
    if not url.host or not url.database or not url.username:
        raise ConfigurationError("La conexion debe indicar host, base de datos y usuario.")
    if url.host.endswith(".invalid") or url.password in {None, "", "CHANGE_ME", "PASSWORD"}:
        raise ConfigurationError(
            "Completa el endpoint y la contraseña de la base proporcionados por TI."
        )
    if settings.app_env == "production":
        if not migration:
            if "127.0.0.1" not in settings.trusted_proxy_ips:
                raise ConfigurationError(
                    "El perfil Linux requiere el proxy local 127.0.0.1 en TRUSTED_PROXY_IPS."
                )
            if settings.entra_ca_bundle and (
                not Path(settings.entra_ca_bundle).is_absolute()
                or not Path(settings.entra_ca_bundle).is_file()
            ):
                raise ConfigurationError("No se puede leer ENTRA_CA_BUNDLE.")
            if settings.entra_ca_bundle:
                ssl.create_default_context().load_verify_locations(cafile=settings.entra_ca_bundle)
    return settings


def check_database(settings, *, migration=False, connection_only=False):
    """Read-only validation; no schema creation, upgrades or operational writes."""
    url = (settings.migration_database_url or settings.database_url).get_secret_value()
    engine = build_server_engine(url)
    expected = make_url(url)
    try:
        with engine.connect() as connection:
            dialect = connection.dialect.name
            if dialect == "mssql":
                check_sql_server(connection, expected, migration=migration)
            elif connection.scalar(text("SELECT current_user")) != expected.username:
                raise ConfigurationError("La identidad efectiva de PostgreSQL no coincide.")
            if not migration and not connection_only:
                if installed_revisions(connection) != migration_heads(dialect):
                    raise ConfigurationError("Las migraciones no corresponden a esta versión.")
    finally:
        engine.dispose()


def check_sql_server(connection, expected, *, migration):
    login, database, major, compatibility = connection.execute(
        text(
            "SELECT ORIGINAL_LOGIN(), DB_NAME(), CONVERT(int, SERVERPROPERTY('ProductMajorVersion')), "
            "compatibility_level FROM sys.databases WHERE database_id = DB_ID()"
        )
    ).one()
    if login != expected.username or database.casefold() != expected.database.casefold():
        raise ConfigurationError("La conexión a SQL Server usa otro usuario o base.")
    if database.lower() in {"master", "model", "msdb", "tempdb"}:
        raise ConfigurationError("Usa una base de datos dedicada a MasterLogistica.")
    if major < 14 or compatibility < 130:
        raise ConfigurationError(
            "Se requiere SQL Server 2017 o superior con nivel de compatibilidad 130 o superior."
        )
    if not migration:
        access = connection.execute(
            text(
                "SELECT USER_NAME(), SCHEMA_NAME(), IS_SRVROLEMEMBER('sysadmin'), "
                "IS_ROLEMEMBER('db_owner'), HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL'), "
                "HAS_PERMS_BY_NAME('dbo', 'SCHEMA', 'ALTER')"
            )
        ).one()
        user, schema, *privileges = access
        if user != expected.username or schema != "dbo" or any(privileges):
            raise ConfigurationError("Configura el usuario de API restringido con esquema dbo.")


def check_pair(api, migration):
    first = make_url(api.database_url.get_secret_value())
    second = make_url(
        (migration.migration_database_url or migration.database_url).get_secret_value()
    )

    def endpoint(url):
        default_port = 1433 if url.get_backend_name() == "mssql" else 5432
        return url.drivername, url.host.lower(), url.port or default_port, url.database

    if endpoint(first) != endpoint(second):
        raise ConfigurationError(
            "API y migraciones deben usar el mismo motor, endpoint, puerto y base."
        )


def probe(settings, port, timeout):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/health/ready",
        headers={
            "Host": urlsplit(settings.allowed_origins[0]).netloc,
            "X-Forwarded-Proto": "https",
        },
    )
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with opener.open(request, timeout=3) as response:
                if (
                    response.url == request.full_url
                    and json.load(response).get("status") == "ready"
                ):
                    print("API lista. Base de datos y migraciones disponibles.")
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise ConfigurationError(
        "La API no quedo lista. Revisa el servicio y la conexión a la base de datos."
    )


def serve(settings: Settings, *, port=8000):
    import uvicorn

    from app.main import create_app

    # Serving uses only the validated object, with no inherited database/migration
    # identity left in the API process environment.
    for key in list(os.environ):
        if key.lower() in Settings.model_fields or key.lower() in MigrationSettings.model_fields:
            os.environ.pop(key)
    uvicorn.run(
        create_app(settings),
        host="127.0.0.1",
        port=port,
        proxy_headers=True,
        forwarded_allow_ips=settings.trusted_proxy_ips,
        access_log=False,
        server_header=False,
        timeout_graceful_shutdown=25,
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("check", "serve", "probe", "migrate", "bootstrap-admin"))
    parser.add_argument("--env-file", type=Path, required=True)
    parser.add_argument(
        "--migration", action="store_true", help="Revisar la configuracion del DBA."
    )
    parser.add_argument(
        "--database", action="store_true", help="Comprobar la conexión sin modificar datos."
    )
    parser.add_argument(
        "--connection-only", action="store_true", help="Comprobar conexion antes de migrar."
    )
    parser.add_argument(
        "--migration-env-file",
        type=Path,
        help="Comprobar que los dos roles apuntan a la misma base.",
    )
    parser.add_argument(
        "--development", action="store_true", help="Solo check de configuracion local."
    )
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--timeout", type=int, default=60)
    parser.add_argument("--object-id", type=UUID)
    parser.add_argument("--email")
    parser.add_argument("--display-name")
    parser.add_argument("--analyst-code", type=int)
    parser.add_argument("--last-reference-sequence", type=int, default=0)
    args = parser.parse_args(argv)
    if args.development and args.action != "check":
        parser.error("--development solo se admite para check")
    if args.migration and args.action not in {"check", "migrate", "bootstrap-admin"}:
        parser.error("La API no admite credenciales de migracion")
    if args.migration_env_file and (args.action != "check" or args.migration):
        parser.error("La comprobacion de las dos conexiones solo se admite en check de API")
    if not 1 <= args.timeout <= 600 or not 1024 <= args.port <= 65535:
        parser.error("Puerto o tiempo de espera fuera del rango admitido")
    try:
        migration = args.migration or args.action in {"migrate", "bootstrap-admin"}
        settings = load_configuration(
            args.env_file, migration=migration, development=args.development
        )
        if args.migration_env_file:
            job = load_configuration(args.migration_env_file, migration=True)
            check_pair(settings, job)
        if args.action == "check":
            if args.database:
                check_database(settings, migration=migration, connection_only=args.connection_only)
            print(
                json.dumps(
                    {
                        "configuration": "ok",
                        "mode": settings.app_env,
                        "database": "ok" if args.database else "not_checked",
                    }
                )
            )
        elif args.action == "serve":
            serve(settings, port=args.port)
        elif args.action == "probe":
            probe(settings, args.port, args.timeout)
        elif args.action == "migrate":
            config = Config(str(BACKEND / "alembic.ini"))
            config.attributes["migration_settings"] = settings
            url = make_url(
                (settings.migration_database_url or settings.database_url).get_secret_value()
            )
            config.set_main_option("script_location", str(migration_path(url.get_backend_name())))
            check_database(settings, migration=True)
            command.upgrade(config, "head")
            print("Migraciones aplicadas.")
        else:
            from app.cli import bootstrap_admin

            if not all((args.object_id, args.email, args.display_name)):
                raise ConfigurationError(
                    "Indica object-id, email y display-name del administrador aprobado."
                )
            bootstrap_admin(
                settings,
                args.object_id,
                args.email,
                args.display_name,
                args.analyst_code,
                args.last_reference_sequence,
            )
            print("Administrador inicial aprovisionado.")
        return 0
    except ValidationError as error:
        fields = sorted(
            {
                str(item["loc"][0]) if item["loc"] else "configuracion"
                for item in error.errors(include_input=False, include_context=False)
            }
        )
        print("ERROR: revisa " + ", ".join(fields) + ". No se muestran valores de secretos.")
    except ConfigurationError as error:
        print(f"ERROR: {error}")
    except Exception:
        # Drivers and TLS libraries can include credentials in exception messages.
        print(
            "ERROR: no se completo la operacion. Revisa conectividad, certificados, permisos y esquema con TI/DBA."
        )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
