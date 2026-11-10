"""SQLite persistence: weekly snapshots + multiple manager profiles.

Player data (``snapshots`` / ``players``) is global — the CSV is the same for
every profile. Everything that belongs to one manager is scoped by
``profile_id``: settings, squad and chips. The active profile lives in the
legacy ``settings`` table together with ``active_snapshot_id`` so that both
global switches stay in one place.

Profiles were introduced after the first release, so ``init_db`` migrates the
old single-profile tables into profile #1 without losing the saved squad.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .config import DEFAULT_SETTINGS

# FPL_DB_PATH lets you run several independent instances (or isolated tests).
DB_PATH = Path(os.environ.get("FPL_DB_PATH", Path(__file__).resolve().parent.parent / "data" / "app.db"))
_LOCK = threading.RLock()

GLOBAL_KEYS = {"active_snapshot_id", "active_profile_id"}
DEFAULT_PROFILE_NAME = "Моя команда"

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
CREATE TABLE IF NOT EXISTS profiles (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    is_active  INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS profile_settings (
    profile_id INTEGER NOT NULL,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    PRIMARY KEY (profile_id, key)
);
CREATE TABLE IF NOT EXISTS profile_squad (
    profile_id INTEGER PRIMARY KEY,
    data       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_chips (
    profile_id INTEGER NOT NULL,
    chip       TEXT NOT NULL,
    period     INTEGER NOT NULL,
    status     TEXT NOT NULL DEFAULT 'available',
    gameweek   INTEGER,
    note       TEXT,
    updated_at TEXT,
    PRIMARY KEY (profile_id, chip, period)
);
"""

CHIP_STATUSES = ("available", "planned", "used")

EMPTY_SQUAD: dict[str, Any] = {
    "player_ids": [],
    "captain_id": None,
    "vice_id": None,
    "bank": 0.0,
    "free_transfers": 1,
    "purchase_prices": {},
    "is_demo": False,
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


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


# ---------------------------------------------------------------- schema init
def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
    ).fetchone()
    return row is not None


def _legacy_tables(conn: sqlite3.Connection) -> bool:
    return _table_exists(conn, "squad") or _table_exists(conn, "chips")


def _migrate_legacy(conn: sqlite3.Connection) -> int | None:
    """Move the single-profile data of an older database into profile #1."""
    if not _legacy_tables(conn):
        return None
    existing = conn.execute("SELECT COUNT(*) AS n FROM profiles").fetchone()["n"]
    if existing:
        return None  # already migrated

    created = _now()
    cur = conn.execute(
        "INSERT INTO profiles(name, created_at, updated_at, is_active) VALUES(?, ?, ?, 1)",
        (DEFAULT_PROFILE_NAME, created, created),
    )
    profile_id = int(cur.lastrowid)

    if _table_exists(conn, "settings"):
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        for row in rows:
            if row["key"] in GLOBAL_KEYS:
                continue
            conn.execute(
                "INSERT OR REPLACE INTO profile_settings(profile_id, key, value) VALUES(?, ?, ?)",
                (profile_id, row["key"], row["value"]),
            )

    if _table_exists(conn, "squad"):
        row = conn.execute("SELECT data FROM squad WHERE id = 1").fetchone()
        if row:
            conn.execute(
                "INSERT OR REPLACE INTO profile_squad(profile_id, data) VALUES(?, ?)",
                (profile_id, row["data"]),
            )

    if _table_exists(conn, "chips"):
        rows = conn.execute("SELECT * FROM chips").fetchall()
        for row in rows:
            conn.execute(
                "INSERT OR REPLACE INTO profile_chips(profile_id, chip, period, status, gameweek, note, updated_at) "
                "VALUES(?, ?, ?, ?, ?, ?, ?)",
                (profile_id, row["chip"], row["period"], row["status"], row["gameweek"],
                 row["note"], row["updated_at"]),
            )

    conn.execute(
        "INSERT INTO settings(key, value) VALUES('active_profile_id', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (json.dumps(profile_id),),
    )
    return profile_id


def init_db() -> None:
    with connection() as conn:
        conn.executescript(SCHEMA)
        _migrate_legacy(conn)
        if conn.execute("SELECT COUNT(*) AS n FROM profiles").fetchone()["n"] == 0:
            created = _now()
            conn.execute(
                "INSERT INTO profiles(name, created_at, updated_at, is_active) VALUES(?, ?, ?, 1)",
                (DEFAULT_PROFILE_NAME, created, created),
            )
        # Guarantee exactly one active profile.
        active = conn.execute("SELECT id FROM profiles WHERE is_active = 1 LIMIT 1").fetchone()
        if not active:
            first = conn.execute("SELECT id FROM profiles ORDER BY id LIMIT 1").fetchone()
            conn.execute("UPDATE profiles SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END",
                         (first["id"],))
            conn.execute(
                "INSERT INTO settings(key, value) VALUES('active_profile_id', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(first["id"]),),
            )


# -------------------------------------------------------------------- profiles
def _profile_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "active": bool(row["is_active"]),
    }


def list_profiles() -> list[dict[str, Any]]:
    with connection() as conn:
        rows = conn.execute("SELECT * FROM profiles ORDER BY id").fetchall()
        result = []
        for row in rows:
            profile = _profile_row(row)
            squad_row = conn.execute(
                "SELECT data FROM profile_squad WHERE profile_id = ?", (profile["id"],)
            ).fetchone()
            squad = {**EMPTY_SQUAD, **(json.loads(squad_row["data"]) if squad_row else {})}
            used = conn.execute(
                "SELECT COUNT(*) AS n FROM profile_chips WHERE profile_id = ? AND status = 'used'",
                (profile["id"],),
            ).fetchone()["n"]
            profile["squad_size"] = len(squad.get("player_ids") or [])
            profile["is_demo"] = bool(squad.get("is_demo"))
            profile["chips_used"] = int(used)
            result.append(profile)
    return result


def get_active_profile_id() -> int:
    with connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key = 'active_profile_id'").fetchone()
        if row:
            try:
                pid = int(json.loads(row["value"]))
                exists = conn.execute("SELECT 1 FROM profiles WHERE id = ?", (pid,)).fetchone()
                if exists:
                    return pid
            except (ValueError, TypeError):
                pass
        fallback = conn.execute("SELECT id FROM profiles ORDER BY id LIMIT 1").fetchone()
        if fallback is None:
            return 0
        return int(fallback["id"])


def get_active_profile() -> dict[str, Any]:
    pid = get_active_profile_id()
    profile = next((p for p in list_profiles() if p["id"] == pid), None)
    return profile or {"id": pid, "name": DEFAULT_PROFILE_NAME, "active": True,
                       "squad_size": 0, "is_demo": False, "chips_used": 0}


def create_profile(name: str, copy_from: int | None = None) -> dict[str, Any]:
    name = (name or "").strip() or DEFAULT_PROFILE_NAME
    now = _now()
    with connection() as conn:
        cur = conn.execute(
            "INSERT INTO profiles(name, created_at, updated_at, is_active) VALUES(?, ?, ?, 0)",
            (name, now, now),
        )
        profile_id = int(cur.lastrowid)
        if copy_from:
            source = conn.execute("SELECT * FROM profiles WHERE id = ?", (copy_from,)).fetchone()
            if source:
                for row in conn.execute(
                    "SELECT key, value FROM profile_settings WHERE profile_id = ?", (copy_from,)
                ).fetchall():
                    conn.execute(
                        "INSERT OR REPLACE INTO profile_settings(profile_id, key, value) VALUES(?, ?, ?)",
                        (profile_id, row["key"], row["value"]),
                    )
                squad_row = conn.execute(
                    "SELECT data FROM profile_squad WHERE profile_id = ?", (copy_from,)
                ).fetchone()
                if squad_row:
                    conn.execute(
                        "INSERT OR REPLACE INTO profile_squad(profile_id, data) VALUES(?, ?)",
                        (profile_id, squad_row["data"]),
                    )
                for row in conn.execute(
                    "SELECT * FROM profile_chips WHERE profile_id = ?", (copy_from,)
                ).fetchall():
                    conn.execute(
                        "INSERT OR REPLACE INTO profile_chips"
                        "(profile_id, chip, period, status, gameweek, note, updated_at) "
                        "VALUES(?, ?, ?, ?, ?, ?, ?)",
                        (profile_id, row["chip"], row["period"], row["status"],
                         row["gameweek"], row["note"], row["updated_at"]),
                    )
    return next(p for p in list_profiles() if p["id"] == profile_id)


def rename_profile(profile_id: int, name: str) -> dict[str, Any]:
    name = (name or "").strip()
    if not name:
        raise ValueError("Название профиля не может быть пустым")
    with connection() as conn:
        conn.execute("UPDATE profiles SET name = ?, updated_at = ? WHERE id = ?",
                     (name[:60], _now(), profile_id))
    return next((p for p in list_profiles() if p["id"] == profile_id), {})


def activate_profile(profile_id: int) -> dict[str, Any]:
    with connection() as conn:
        row = conn.execute("SELECT id FROM profiles WHERE id = ?", (profile_id,)).fetchone()
        if not row:
            raise KeyError(profile_id)
        conn.execute("UPDATE profiles SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END",
                     (profile_id,))
        conn.execute("UPDATE profiles SET updated_at = ? WHERE id = ?", (_now(), profile_id))
        conn.execute(
            "INSERT INTO settings(key, value) VALUES('active_profile_id', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (json.dumps(int(profile_id)),),
        )
    return get_active_profile()


def delete_profile(profile_id: int) -> int:
    """Delete a profile and return the id of the profile that is active now."""
    with connection() as conn:
        row = conn.execute("SELECT id, is_active FROM profiles WHERE id = ?", (profile_id,)).fetchone()
        if not row:
            raise KeyError(profile_id)
        total = conn.execute("SELECT COUNT(*) AS n FROM profiles").fetchone()["n"]
        if total <= 1:
            raise ValueError("Нельзя удалить последний профиль")
        conn.execute("DELETE FROM profile_settings WHERE profile_id = ?", (profile_id,))
        conn.execute("DELETE FROM profile_squad WHERE profile_id = ?", (profile_id,))
        conn.execute("DELETE FROM profile_chips WHERE profile_id = ?", (profile_id,))
        conn.execute("DELETE FROM profiles WHERE id = ?", (profile_id,))
        if row["is_active"]:
            fallback = conn.execute("SELECT id FROM profiles ORDER BY id LIMIT 1").fetchone()
            conn.execute("UPDATE profiles SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END",
                         (fallback["id"],))
            conn.execute(
                "INSERT INTO settings(key, value) VALUES('active_profile_id', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(int(fallback["id"])),),
            )
    return get_active_profile_id()


# -------------------------------------------------------------------- settings
def _read_profile_settings(profile_id: int) -> dict[str, Any]:
    with connection() as conn:
        rows = conn.execute(
            "SELECT key, value FROM profile_settings WHERE profile_id = ?", (profile_id,)
        ).fetchall()
    return {r["key"]: json.loads(r["value"]) for r in rows}


def get_settings(profile_id: int | None = None) -> dict[str, Any]:
    pid = profile_id if profile_id is not None else get_active_profile_id()
    stored = _read_profile_settings(pid)
    merged = {**DEFAULT_SETTINGS, **stored}
    merged["fdr"] = {**DEFAULT_SETTINGS["fdr"], **(stored.get("fdr") or {})}
    return merged


def save_settings(patch: dict[str, Any], profile_id: int | None = None) -> dict[str, Any]:
    pid = profile_id if profile_id is not None else get_active_profile_id()
    current = get_settings(pid)
    current.update(patch)
    with connection() as conn:
        conn.executemany(
            "INSERT INTO profile_settings(profile_id, key, value) VALUES(?, ?, ?) "
            "ON CONFLICT(profile_id, key) DO UPDATE SET value = excluded.value",
            [(pid, k, json.dumps(v, ensure_ascii=False)) for k, v in current.items()
             if k not in GLOBAL_KEYS],
        )
        conn.execute("UPDATE profiles SET updated_at = ? WHERE id = ?", (_now(), pid))
    return current


def replace_settings(settings: dict[str, Any], profile_id: int | None = None) -> dict[str, Any]:
    """Overwrite the whole settings set (used by import)."""
    pid = profile_id if profile_id is not None else get_active_profile_id()
    clean = {k: v for k, v in (settings or {}).items() if k not in GLOBAL_KEYS}
    with connection() as conn:
        conn.execute("DELETE FROM profile_settings WHERE profile_id = ?", (pid,))
        conn.executemany(
            "INSERT INTO profile_settings(profile_id, key, value) VALUES(?, ?, ?)",
            [(pid, k, json.dumps(v, ensure_ascii=False)) for k, v in clean.items()],
        )
        conn.execute("UPDATE profiles SET updated_at = ? WHERE id = ?", (_now(), pid))
    return get_settings(pid)


# ----------------------------------------------------------------------- squad
def get_squad(profile_id: int | None = None) -> dict[str, Any]:
    pid = profile_id if profile_id is not None else get_active_profile_id()
    with connection() as conn:
        row = conn.execute(
            "SELECT data FROM profile_squad WHERE profile_id = ?", (pid,)
        ).fetchone()
    if not row:
        return dict(EMPTY_SQUAD)
    data = json.loads(row["data"])
    return {**EMPTY_SQUAD, **data}


def save_squad(squad: dict[str, Any], profile_id: int | None = None) -> dict[str, Any]:
    pid = profile_id if profile_id is not None else get_active_profile_id()
    clean = {**EMPTY_SQUAD, **squad}
    with connection() as conn:
        conn.execute(
            "INSERT INTO profile_squad(profile_id, data) VALUES(?, ?) "
            "ON CONFLICT(profile_id) DO UPDATE SET data = excluded.data",
            (pid, json.dumps(clean, ensure_ascii=False)),
        )
        conn.execute("UPDATE profiles SET updated_at = ? WHERE id = ?", (_now(), pid))
    return clean


# ------------------------------------------------------------------- snapshots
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


# ---------------------------------------------------------------------- chips
def list_chips(profile_id: int | None = None) -> list[dict[str, Any]]:
    """Saved chip usage, one row per (chip, half of the season)."""
    pid = profile_id if profile_id is not None else get_active_profile_id()
    with connection() as conn:
        rows = conn.execute(
            "SELECT chip, period, status, gameweek, note, updated_at FROM profile_chips "
            "WHERE profile_id = ? ORDER BY period, chip",
            (pid,),
        ).fetchall()
    return [dict(r) for r in rows]


def save_chip(
    chip: str,
    period: int,
    status: str,
    gameweek: int | None = None,
    note: str | None = None,
    profile_id: int | None = None,
) -> dict[str, Any]:
    if status not in CHIP_STATUSES:
        raise ValueError(f"Неизвестный статус чипа: {status}")
    pid = profile_id if profile_id is not None else get_active_profile_id()
    now = _now()
    if status == "available":
        gameweek = None
    with connection() as conn:
        conn.execute(
            "INSERT INTO profile_chips(profile_id, chip, period, status, gameweek, note, updated_at) "
            "VALUES(?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(profile_id, chip, period) DO UPDATE SET status = excluded.status, "
            "gameweek = excluded.gameweek, note = excluded.note, updated_at = excluded.updated_at",
            (pid, chip, int(period), status, gameweek, note, now),
        )
        conn.execute("UPDATE profiles SET updated_at = ? WHERE id = ?", (now, pid))
    return {"chip": chip, "period": int(period), "status": status,
            "gameweek": gameweek, "note": note, "updated_at": now}


def reset_chips(profile_id: int | None = None) -> None:
    pid = profile_id if profile_id is not None else get_active_profile_id()
    with connection() as conn:
        conn.execute("DELETE FROM profile_chips WHERE profile_id = ?", (pid,))


# -------------------------------------------------------------- export/import
def export_profile(profile_id: int | None = None) -> dict[str, Any]:
    """Everything a manager needs to restore their team elsewhere."""
    pid = profile_id if profile_id is not None else get_active_profile_id()
    profile = next((p for p in list_profiles() if p["id"] == pid), None)
    if profile is None:
        raise KeyError(pid)
    settings = get_settings(pid)
    settings.pop("active_snapshot_id", None)
    return {
        "format": "fpl-helper-profile",
        "version": 1,
        "exported_at": _now(),
        "profile": {
            "name": profile["name"],
            "created_at": profile["created_at"],
        },
        "settings": settings,
        "squad": get_squad(pid),
        "chips": list_chips(pid),
    }


def export_all_profiles() -> dict[str, Any]:
    profiles = []
    for profile in list_profiles():
        data = export_profile(profile["id"])
        profiles.append({**data, "active": profile["active"]})
    return {
        "format": "fpl-helper-backup",
        "version": 1,
        "exported_at": _now(),
        "profiles": profiles,
        "snapshots": [
            {k: s[k] for k in ("id", "filename", "uploaded_at", "extracted_at", "player_count")}
            for s in list_snapshots()
        ],
        "active_snapshot_id": get_active_snapshot_id(),
    }


def _apply_payload(profile_id: int, payload: dict[str, Any], *, replace: bool) -> None:
    settings = payload.get("settings") or {}
    squad = payload.get("squad") or {}
    chips = payload.get("chips") or []
    if replace:
        replace_settings(settings, profile_id)
        save_squad({**EMPTY_SQUAD, **squad}, profile_id)
        reset_chips(profile_id)
    else:
        if settings:
            save_settings(settings, profile_id)
        if squad:
            save_squad({**get_squad(profile_id), **squad}, profile_id)
    for chip in chips:
        try:
            save_chip(
                str(chip["chip"]), int(chip["period"]), str(chip.get("status", "available")),
                chip.get("gameweek"), chip.get("note"), profile_id,
            )
        except (KeyError, TypeError, ValueError):
            continue


def import_profile(payload: dict[str, Any], name: str | None = None,
                   profile_id: int | None = None) -> dict[str, Any]:
    """Create a new profile from an export, or overwrite an existing one."""
    if payload.get("format") not in ("fpl-helper-profile", "fpl-helper-backup"):
        raise ValueError("Неизвестный формат файла: ожидается выгрузка FPL Helper")
    data = payload
    if payload.get("format") == "fpl-helper-backup":
        profiles = payload.get("profiles") or []
        if not profiles:
            raise ValueError("В резервной копии нет профилей")
        data = profiles[0]
    if not isinstance(data.get("settings"), dict) and not data.get("squad"):
        raise ValueError("В файле нет данных состава")

    if profile_id is not None:
        renamed = name or (data.get("profile") or {}).get("name")
        if renamed:
            rename_profile(profile_id, renamed)
        _apply_payload(profile_id, data, replace=True)
        return next(p for p in list_profiles() if p["id"] == profile_id)

    label = name or (data.get("profile") or {}).get("name") or "Импортированная команда"
    created = create_profile(label)
    _apply_payload(created["id"], data, replace=True)
    return next(p for p in list_profiles() if p["id"] == created["id"])
