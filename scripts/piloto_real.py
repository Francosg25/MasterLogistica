"""Manage the independent PilotoMasterLogisticaReal database and Excel loads."""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import subprocess
from contextlib import closing
from hashlib import file_digest
from pathlib import Path
from uuid import uuid4

from local_dev import ROOT, LocalError, checkout_lock, read_json
from native_dev import Native, control_request
from native_dev import main as native_main

PILOT_NAME = "PilotoMasterLogisticaReal"
PILOT_ID = 0x4D4C5052  # SQLite application_id for a pilot created after a reset.


def pilot_database(bundle):
    database = bundle / "piloto_real.db"
    if database.is_symlink() or (database.exists() and not database.is_file()):
        raise LocalError("piloto_real.db debe ser un archivo de esta carpeta.")
    return database


def pilot_seed(bundle):
    assets = bundle / "DatosIniciales"
    if not assets.is_dir():
        assets = bundle  # Earlier bundles put the seed and manifest next to the launcher.
    return assets / "piloto_inicial.db", assets / "piloto_manifest.json"


def clear_sidecars(database):
    for suffix in ("-wal", "-shm", "-journal"):
        database.with_name(database.name + suffix).unlink(missing_ok=True)


def verify_pilot(database, manifest_path):
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as connection:
        if connection.execute("PRAGMA application_id").fetchone() == (PILOT_ID,):
            return
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        version = connection.execute("SELECT version FROM local_schema_version").fetchone()
        evidence = connection.execute(
            "SELECT evidence FROM reconciliation_logs WHERE event_type = 'LOCAL_PILOT_CREATED'"
        ).fetchone()
        if version and evidence and json.loads(evidence[0]).get("format") == manifest["format"]:
            return
    raise LocalError("piloto_real.db no corresponde al piloto de esta carpeta.")


def prepare(bundle):
    database = pilot_database(bundle)
    seed, manifest_path = pilot_seed(bundle)
    if database.exists():
        verify_pilot(database, manifest_path)
        return database
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    staging = bundle / f"piloto_real.db.preparando-{uuid4().hex}"
    try:
        shutil.copyfile(seed, staging)
        with staging.open("rb") as handle:
            if file_digest(handle, "sha256").hexdigest() != manifest["seed_sha256"]:
                raise LocalError("La base inicial está incompleta. Vuelve a extraer el ZIP.")
        verify_pilot(staging, manifest_path)
        clear_sidecars(database)
        staging.replace(database)
    finally:
        staging.unlink(missing_ok=True)
    print(f"Prueba preparada con {manifest['row_count']:,} filas iniciales.", flush=True)
    return database


def running_pilot_token(native, database):
    token = read_json(native.state).get("token")
    current = control_request(native.state, "status", token=token) if token else None
    if current and current.get("database") and Path(current["database"]).resolve() == database:
        return token
    return None


def reset(native, bundle):
    database = pilot_database(bundle)
    _, manifest = pilot_seed(bundle)
    if database.exists():
        verify_pilot(database, manifest)
    print(f"Base del piloto: {database}")
    print("Se borrarán sus embarques, provisiones, facturas, documentos e historial.")
    if input("Escribe BORRAR PILOTO para empezar en blanco: ").strip().upper() != "BORRAR PILOTO":
        print("Borrado cancelado.")
        return
    if token := running_pilot_token(native, database):
        native.stop_session(token=token)
    with checkout_lock(native.core.data / "native-start.lock"):
        database = pilot_database(bundle)
        if database.exists():
            verify_pilot(database, manifest)
            with closing(
                sqlite3.connect(database.as_uri() + "?mode=rw", uri=True, timeout=1)
            ) as connection:
                # Checkpoint this file while stopped. A live connection must not keep an old WAL.
                if connection.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                    raise LocalError("Cierra la sesión del piloto antes de vaciar su base.")
                connection.execute("BEGIN EXCLUSIVE")
                connection.rollback()
        staging = bundle / f"piloto_real.db.vaciando-{uuid4().hex}"
        try:
            with closing(sqlite3.connect(staging)) as connection:
                connection.execute(f"PRAGMA application_id={PILOT_ID}")
            clear_sidecars(database)
            # The marked SQLite file is deliberately empty. The ordinary local
            # initializer creates its five masters at the next start or import.
            staging.replace(database)
        finally:
            staging.unlink(missing_ok=True)
    print("Piloto vacío. Abre INICIAR_PILOTO_REAL.bat para cargar los masters desde la web.")


def import_masters(native, args, database):
    args.database = str(database)
    args.install = False
    python = native.backend(args)[0]
    command = [python, "-m", "app.pilot_import", "--database", str(database)]
    for path in args.archivo or ():
        command.extend(["--archivo", str(Path(path).resolve())])
    for name in ("master", "hoja"):
        if getattr(args, name):
            command.extend(["--" + name, getattr(args, name)])
    return subprocess.call(command, cwd=native.root / "backend", env=native.core.env)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("start", "stop", "reset", "import"))
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--skip-install", action="store_true")
    parser.add_argument("--python", help="Ruta del Python autorizado que usa MasterLogistica.")
    parser.add_argument(
        "--timeout", default=180, type=int, choices=range(10, 601), metavar="10-600"
    )
    parser.add_argument("--archivo", action="append")
    parser.add_argument("--master", choices=("DENI", "MAG", "NAT", "ANDREA", "ALEXA"))
    parser.add_argument("--hoja")
    args = parser.parse_args(argv)
    bundle = ROOT / PILOT_NAME
    if bundle.resolve() != bundle or not bundle.is_dir():
        print(f"Coloca {PILOT_NAME} dentro de MasterLogistica, junto a backend y frontend.")
        return 1
    native = Native()
    try:
        with checkout_lock(native.core.data / "piloto-real-prepare.lock"):
            if args.action == "stop":
                if token := running_pilot_token(native, pilot_database(bundle)):
                    native.stop_session(token=token)
                    print("Se detuvo el piloto.")
                else:
                    print("El piloto de esta carpeta no está abierto.")
                return 0
            if args.action == "reset":
                reset(native, bundle)
                return 0
            database = prepare(bundle)
            if args.action == "import":
                return import_masters(native, args, database)
        command = ["start", "--database", str(database), "--timeout", str(args.timeout)]
        if args.python:
            command.extend(["--python", args.python])
        for flag in ("skip_install", "no_browser"):
            if getattr(args, flag):
                command.append("--" + flag.replace("_", "-"))
        print(f"Base del piloto: {database}", flush=True)
        return native_main(command)
    except (LocalError, OSError, KeyError, ValueError, EOFError, sqlite3.Error) as error:
        print(f"ERROR: {error}")
        return 1
    except KeyboardInterrupt:
        print("Operación interrumpida.")
        return 130
    finally:
        native.cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
