"""Tiny SQLite persistence layer: weekly CSV snapshots, settings and the squad."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from .config import DEFAULT_SETTINGS

# FPL_DB_PATH lets you run several independent instances (or isolated tests).
DB_PATH = Path(os.environ.get("FPL_DB_PATH", Path(__file__).resolve().parent.parent / "data" / "app.db"))
_LOCK = threading.RLock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    filename      TEXT NOT NULL,
    uploaded_at   TEXT NOT NULL,
    extracted_at  TEXT,
    player_count  INTEGER NOT NULL,
    columns       TEXT NOT NULL,
    warnings      TEXT NOT NULL,
    checksum      TEXT
);
CREATE TABLE IF NOT EXISTS players (
    snapshot_id INTEGER NOT NULL,
    player_id   INTEGER NOT NULL,
    data        TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_players_snapshot ON players(snapshot_id);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS squad (
    id   INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL
);
"""

EMPTY_SQUAD: dict[str, Any] = {
    "player_ids": [],
    "captain_id": None,
    "vice_id": None,
    "bank": 0.0,
    "free_transfers": 1,
    "purchase_prices": {},
    "is_demo": False,
}


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


@contextmanager
def connection() -> Iterator[sqlite3.Connection]:
    with _LOCK:
        conn = _connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def init_db() -> None:
    with connection() as conn:
        conn.executescript(SCHEMA)


# --------------------------------------------------------------------- settings
def get_settings() -> dict[str, Any]:
    with connection() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    stored = {r["key"]: json.loads(r["value"]) for r in rows}
    merged = {**DEFAULT_SETTINGS, **stored}
    merged["fdr"] = {**DEFAULT_SETTINGS["fdr"], **(stored.get("fdr") or {})}
    return merged


def save_settings(patch: dict[str, Any]) -> dict[str, Any]:
    current = get_settings()
    current.update(patch)
    with connection() as conn:
        conn.executemany(
            "INSERT INTO settings(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [(k, json.dumps(v, ensure_ascii=False)) for k, v in current.items()],
        )
    return current


# ------------------------------------------------------------------------- squad
def get_squad() -> dict[str, Any]:
    with connection() as conn:
        row = conn.execute("SELECT data FROM squad WHERE id = 1").fetchone()
    if not row:
        return dict(EMPTY_SQUAD)
    data = json.loads(row["data"])
    return {**EMPTY_SQUAD, **data}


def save_squad(squad: dict[str, Any]) -> dict[str, Any]:
    clean = {**EMPTY_SQUAD, **squad}
    with connection() as conn:
        conn.execute(
            "INSERT INTO squad(id, data) VALUES(1, ?) "
            "ON CONFLICT(id) DO UPDATE SET data = excluded.data",
            (json.dumps(clean, ensure_ascii=False),),
        )
    return clean


# --------------------------------------------------------------------- snapshots
def create_snapshot(
    filename: str,
    uploaded_at: str,
    extracted_at: str | None,
    rows: list[dict[str, Any]],
    columns: list[str],
    warnings: list[str],
    checksum: str,
) -> int:
    with connection() as conn:
        cur = conn.execute(
            "INSERT INTO snapshots(filename, uploaded_at, extracted_at, player_count, columns, warnings, checksum) "
            "VALUES(?, ?, ?, ?, ?, ?, ?)",
            (filename, uploaded_at, extracted_at, len(rows),
             json.dumps(columns), json.dumps(warnings, ensure_ascii=False), checksum),
        )
        sid = int(cur.lastrowid)
        conn.executemany(
            "INSERT INTO players(snapshot_id, player_id, data) VALUES(?, ?, ?)",
            [(sid, int(r["player_id"]), json.dumps(r, ensure_ascii=False, allow_nan=False))
             for r in rows],
        )
    return sid


def list_snapshots() -> list[dict[str, Any]]:
    with connection() as conn:
        rows = conn.execute(
            "SELECT * FROM snapshots ORDER BY id DESC"
        ).fetchall()
    return [
        {
            "id": r["id"],
            "filename": r["filename"],
            "uploaded_at": r["uploaded_at"],
            "extracted_at": r["extracted_at"],
            "player_count": r["player_count"],
            "columns": json.loads(r["columns"]),
            "warnings": json.loads(r["warnings"]),
            "checksum": r["checksum"],
        }
        for r in rows
    ]


def delete_snapshot(snapshot_id: int) -> None:
    with connection() as conn:
        conn.execute("DELETE FROM players WHERE snapshot_id = ?", (snapshot_id,))
        conn.execute("DELETE FROM snapshots WHERE id = ?", (snapshot_id,))


def get_active_snapshot_id() -> int | None:
    with connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key = 'active_snapshot_id'").fetchone()
        if row:
            try:
                return int(json.loads(row["value"]))
            except (ValueError, TypeError):
                return None
        latest = conn.execute("SELECT MAX(id) AS m FROM snapshots").fetchone()
        return latest["m"] if latest and latest["m"] else None


def set_active_snapshot_id(snapshot_id: int) -> None:
    with connection() as conn:
        conn.execute(
            "INSERT INTO settings(key, value) VALUES('active_snapshot_id', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (json.dumps(snapshot_id),),
        )


def load_players(snapshot_id: int | None = None) -> list[dict[str, Any]]:
    sid = snapshot_id if snapshot_id is not None else get_active_snapshot_id()
    if sid is None:
        return []
    with connection() as conn:
        rows = conn.execute(
            "SELECT data FROM players WHERE snapshot_id = ?", (sid,)
        ).fetchall()
    return [json.loads(r["data"]) for r in rows]


def find_player_in_any_snapshot(player_id: int) -> dict[str, Any] | None:
    """Fallback for squad players that disappeared from the newest export."""
    with connection() as conn:
        rows = conn.execute(
            "SELECT p.data FROM players p JOIN snapshots s ON s.id = p.snapshot_id "
            "WHERE p.player_id = ? ORDER BY s.id DESC LIMIT 1",
            (player_id,),
        ).fetchall()
    return json.loads(rows[0]["data"]) if rows else None
