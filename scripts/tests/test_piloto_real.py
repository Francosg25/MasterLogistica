"""Exercise reset and bootstrap against disposable pilot databases."""

import importlib
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
pilot = importlib.import_module("piloto_real")


class PilotResetTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="piloto real ")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.native = pilot.Native(self.root)
        self.addCleanup(self.native.cleanup)
        self.bundle = self.root / pilot.PILOT_NAME
        (self.bundle / "DatosIniciales").mkdir(parents=True)
        self.seed, manifest = pilot.pilot_seed(self.bundle)
        with closing(sqlite3.connect(self.seed)) as db, db:
            db.execute("CREATE TABLE local_schema_version (version INTEGER)")
            db.execute("INSERT INTO local_schema_version VALUES (1)")
            db.execute("CREATE TABLE reconciliation_logs (event_type TEXT, evidence TEXT)")
            db.execute(
                "INSERT INTO reconciliation_logs VALUES (?, ?)",
                ("LOCAL_PILOT_CREATED", '{"format": "test-seed"}'),
            )
            db.execute("CREATE TABLE shipments (reference TEXT)")
            db.execute("INSERT INTO shipments VALUES ('REF-TEST')")
        self.seed_content = self.seed.read_bytes()
        manifest.write_text(
            json.dumps(
                {
                    "format": "test-seed",
                    "seed_sha256": sha256(self.seed_content).hexdigest(),
                    "row_count": 1,
                }
            ),
            encoding="utf-8",
        )
        self.database = pilot.prepare(self.bundle)

    def test_reset_is_confirmed_and_next_start_keeps_pilot_empty(self):
        regular = self.root / "masterlogistica.db"
        regular.write_bytes(b"base habitual")
        with patch("builtins.input", return_value="cancelar"):
            pilot.reset(self.native, self.bundle)
        self.assertEqual(self.database.read_bytes(), self.seed_content)

        token = "session-token"
        with (
            patch("builtins.input", return_value="BORRAR PILOTO"),
            patch.object(pilot, "running_pilot_token", return_value=token),
            patch.object(self.native, "stop_session") as stop,
        ):
            pilot.reset(self.native, self.bundle)
        stop.assert_called_once_with(token=token)
        self.assertEqual(self.seed.read_bytes(), self.seed_content)
        self.assertEqual(regular.read_bytes(), b"base habitual")
        self.assertEqual(pilot.prepare(self.bundle), self.database)
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("PRAGMA application_id").fetchone(), (pilot.PILOT_ID,))
            self.assertEqual(db.execute("SELECT name FROM sqlite_master").fetchall(), [])

    def test_other_native_session_is_preserved(self):
        with (
            pilot.checkout_lock(self.native.core.data / "native-start.lock"),
            patch("builtins.input", return_value="BORRAR PILOTO"),
            patch.object(pilot, "running_pilot_token", return_value=None),
            patch.object(self.native, "stop_session") as stop,
            self.assertRaisesRegex(pilot.LocalError, "Otro lanzador"),
        ):
            pilot.reset(self.native, self.bundle)
        stop.assert_not_called()
        self.assertEqual(self.database.read_bytes(), self.seed_content)

    def test_refuses_a_different_database_in_the_pilot_folder(self):
        self.database.unlink()
        with closing(sqlite3.connect(self.database)) as db:
            db.execute("CREATE TABLE another_app (value TEXT)")
        content = self.database.read_bytes()
        with patch("builtins.input") as confirm, self.assertRaises(sqlite3.DatabaseError):
            pilot.reset(self.native, self.bundle)
        confirm.assert_not_called()
        self.assertEqual(self.database.read_bytes(), content)
