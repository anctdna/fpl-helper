"""Profiles: isolation, switching, export/import and legacy migration."""
from __future__ import annotations

import json

import pytest

from app import db


def _active_id(client) -> int:
    return client.get("/api/profiles").json()["active"]["id"]


def _profile_ids(client) -> list[int]:
    return [p["id"] for p in client.get("/api/profiles").json()["profiles"]]


# ------------------------------------------------------------------ basics
def test_single_default_profile(client):
    data = client.get("/api/profiles").json()
    assert len(data["profiles"]) == 1
    only = data["profiles"][0]
    assert only["active"] is True
    assert only["id"] == data["active"]["id"]
    assert only["name"] == db.DEFAULT_PROFILE_NAME
    assert only["squad_size"] == 15
    assert only["is_demo"] is True


def test_bootstrap_exposes_profiles(client):
    boot = client.get("/api/bootstrap").json()
    assert boot["active_profile"]["id"] == boot["profiles"][0]["id"]
    assert boot["active_profile"]["name"] == boot["profiles"][0]["name"]


def test_create_rename_activate_and_delete(client):
    created = client.post("/api/profiles", json={"name": "Вторая команда"}).json()
    assert len(created["profiles"]) == 2
    new_id = created["created"]["id"]
    assert created["created"]["squad_size"] == 0
    assert created["active"]["id"] != new_id, "создание без activate не переключает профиль"

    renamed = client.put(f"/api/profiles/{new_id}", json={"name": "Команда друга"}).json()
    assert any(p["name"] == "Команда друга" for p in renamed["profiles"])

    activated = client.post(f"/api/profiles/{new_id}/activate").json()
    assert activated["active"]["id"] == new_id
    assert [p for p in activated["profiles"] if p["id"] == new_id][0]["active"] is True

    after_delete = client.delete(f"/api/profiles/{new_id}").json()
    assert len(after_delete["profiles"]) == 1
    assert after_delete["active"]["name"] == db.DEFAULT_PROFILE_NAME


def test_cannot_delete_last_profile(client):
    pid = _active_id(client)
    resp = client.delete(f"/api/profiles/{pid}")
    assert resp.status_code == 400
    assert "последний" in resp.json()["detail"]


def test_create_requires_name(client):
    resp = client.post("/api/profiles", json={"name": "   "})
    assert resp.status_code == 400


def test_create_with_unknown_source(client):
    resp = client.post("/api/profiles", json={"name": "X", "copy_from": 999})
    assert resp.status_code == 404


def test_unknown_profile_returns_404(client):
    assert client.put("/api/profiles/999", json={"name": "X"}).status_code == 404
    assert client.post("/api/profiles/999/activate").status_code == 404
    assert client.delete("/api/profiles/999").status_code == 404
    assert client.get("/api/profiles/999/export").status_code == 404


def test_copy_from_copies_squad_and_settings(client):
    pid = _active_id(client)
    full = client.get("/api/squad").json()["squad"]["player_ids"]
    shortened = full[:11]
    client.put("/api/settings", json={"bank": 2.7, "free_transfers": 2})
    client.put("/api/squad", json={"player_ids": shortened, "is_demo": False})

    resp = client.post("/api/profiles", json={"name": "Копия", "copy_from": pid, "activate": True}).json()
    assert resp["active"]["name"] == "Копия"
    assert resp["active"]["squad_size"] == 11

    copied = client.get("/api/squad").json()["squad"]
    assert copied["player_ids"] == shortened
    assert copied["is_demo"] is False
    assert client.get("/api/bootstrap").json()["settings"]["free_transfers"] == 2

    # edits inside the copy do not leak back into the source profile
    client.put("/api/squad", json={"player_ids": full[:3], "is_demo": False})
    client.post(f"/api/profiles/{pid}/activate")
    original = client.get("/api/squad").json()["squad"]
    assert original["player_ids"] == shortened
    assert original["is_demo"] is False


# --------------------------------------------------------------- isolation
def test_profiles_are_isolated(client):
    first = _active_id(client)
    second = client.post("/api/profiles", json={"name": "Другая"}).json()["created"]["id"]
    client.post(f"/api/profiles/{second}/activate")

    client.put("/api/squad", json={"player_ids": [1, 2, 3], "bank": 1.5, "is_demo": False})
    client.put("/api/settings", json={"free_transfers": 4, "bank": 1.5})
    client.put("/api/chips/bench_boost", json={"period": 1, "status": "used", "gameweek": 8})

    other = client.get("/api/squad").json()["squad"]
    assert other["player_ids"] == [1, 2, 3]
    assert other["bank"] == 1.5
    assert client.get("/api/bootstrap").json()["settings"]["free_transfers"] == 4
    chips = client.get("/api/chips").json()
    assert any(c["status"] == "used" for c in chips["chips"])

    client.post(f"/api/profiles/{first}/activate")
    assert len(client.get("/api/squad").json()["squad"]["player_ids"]) == 15
    assert client.get("/api/bootstrap").json()["settings"]["free_transfers"] == 1
    chips = client.get("/api/chips").json()
    assert not any(c["status"] == "used" for c in chips["chips"])


def test_chip_isolation_between_profiles(client):
    first = _active_id(client)
    second = client.post("/api/profiles", json={"name": "Вторая", "activate": True}).json()["created"]["id"]

    client.put("/api/chips/triple_captain", json={"period": 1, "status": "planned", "gameweek": 9})
    mine = client.get("/api/chips").json()["chips"]
    tc = [c for c in mine if c["code"] == "triple_captain"][0]
    assert tc["status"] == "planned"

    client.post(f"/api/profiles/{first}/activate")
    theirs = client.get("/api/chips").json()["chips"]
    assert [c for c in theirs if c["code"] == "triple_captain"][0]["status"] == "available"

    # deleting a profile drops its chip plan, not the other one's
    client.post(f"/api/profiles/{second}/activate")
    client.put("/api/chips/wildcard", json={"period": 1, "status": "used", "gameweek": 8})
    client.delete(f"/api/profiles/{second}")
    remaining = client.get("/api/chips").json()["chips"]
    assert not any(c["status"] == "used" for c in remaining)
    assert client.get("/api/profiles").json()["active"]["id"] == first


# ----------------------------------------------------------- export/import
def test_export_profile_contains_everything(client):
    client.put("/api/squad", json={"player_ids": [5, 6, 7], "captain_id": 5, "vice_id": 6,
                                   "bank": 2.4, "free_transfers": 2, "is_demo": False})
    client.put("/api/chips/bench_boost", json={"period": 1, "status": "used", "gameweek": 8})
    # purchase prices have no public setter, so seed them the way an import does
    seeded = db.get_squad()
    seeded["purchase_prices"] = {"5": 7.5, "6": 6.0, "7": 5.5}
    db.save_squad(seeded)
    pid = _active_id(client)

    resp = client.get(f"/api/profiles/{pid}/export")
    assert resp.status_code == 200
    assert "attachment" in resp.headers["content-disposition"]
    payload = resp.json()
    assert payload["format"] == "fpl-helper-profile"
    assert payload["version"] == 1
    assert payload["profile"]["name"] == db.DEFAULT_PROFILE_NAME
    assert payload["squad"]["player_ids"] == [5, 6, 7]
    assert payload["squad"]["bank"] == 2.4
    assert payload["squad"]["purchase_prices"] == {"5": 7.5, "6": 6.0, "7": 5.5}
    assert "active_snapshot_id" not in payload["settings"]
    assert [c["chip"] for c in payload["chips"] if c["status"] == "used"] == ["bench_boost"]


def test_export_filename_is_ascii(client):
    pid = _active_id(client)
    disposition = client.get(f"/api/profiles/{pid}/export").headers["content-disposition"]
    disposition.encode("latin-1")  # would raise if Cyrillic leaked into the header
    assert "fpl-team-" in disposition
    assert disposition.endswith('.json"')


def test_import_creates_new_profile(client):
    pid = _active_id(client)
    payload = client.get(f"/api/profiles/{pid}/export").json()
    payload["profile"]["name"] = "Из файла"
    payload["squad"]["player_ids"] = [11, 12, 13]
    payload["squad"]["bank"] = 3.1
    payload["squad"]["is_demo"] = False

    resp = client.post("/api/profiles/import", json={"payload": payload})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["profiles"]) == 2
    assert data["imported"]["name"] == "Из файла"
    assert data["imported"]["squad_size"] == 3
    assert data["active"]["id"] == data["imported"]["id"]

    squad = client.get("/api/squad").json()["squad"]
    assert squad["player_ids"] == [11, 12, 13]
    assert squad["bank"] == 3.1

    # the original profile is untouched
    client.post(f"/api/profiles/{pid}/activate")
    assert len(client.get("/api/squad").json()["squad"]["player_ids"]) == 15


def test_import_can_rename(client):
    payload = client.get(f"/api/profiles/{_active_id(client)}/export").json()
    data = client.post("/api/profiles/import", json={"payload": payload, "name": "Своё имя"}).json()
    assert data["imported"]["name"] == "Своё имя"


def test_import_replaces_existing_profile(client):
    pid = _active_id(client)
    payload = client.get(f"/api/profiles/{pid}/export").json()
    payload["squad"]["player_ids"] = [21, 22]
    payload["squad"]["is_demo"] = False
    payload["settings"]["free_transfers"] = 3
    payload["chips"] = [{"chip": "triple_captain", "period": 1, "status": "used",
                         "gameweek": 9, "note": None}]

    resp = client.post("/api/profiles/import",
                       json={"payload": payload, "replace_profile_id": pid})
    assert resp.status_code == 200
    assert len(resp.json()["profiles"]) == 1, "замена не должна создавать новый профиль"

    assert client.get("/api/squad").json()["squad"]["player_ids"] == [21, 22]
    assert client.get("/api/bootstrap").json()["settings"]["free_transfers"] == 3
    chips = client.get("/api/chips").json()["chips"]
    assert [c for c in chips if c["code"] == "triple_captain"][0]["status"] == "used"


def test_import_accepts_bare_profile_payload(client):
    payload = client.get(f"/api/profiles/{_active_id(client)}/export").json()
    resp = client.post("/api/profiles/import", json=payload)
    assert resp.status_code == 200
    assert len(resp.json()["profiles"]) == 2


def test_import_rejects_garbage(client):
    for body in ({}, {"format": "nope"}, {"format": "fpl-helper-profile"}):
        assert client.post("/api/profiles/import", json=body).status_code == 400
    broken = client.post("/api/profiles/import", content=b"{ not json",
                         headers={"content-type": "application/json"})
    assert broken.status_code == 400


def test_import_with_unknown_replace_target(client):
    payload = client.get(f"/api/profiles/{_active_id(client)}/export").json()
    resp = client.post("/api/profiles/import", json={"payload": payload, "replace_profile_id": 999})
    assert resp.status_code == 404


def test_import_from_backup_takes_first_profile(client):
    pid = _active_id(client)
    client.put("/api/chips/free_hit", json={"period": 1, "status": "used", "gameweek": 8})
    backup = client.get("/api/backup").json()
    assert backup["format"] == "fpl-helper-backup"
    assert len(backup["profiles"]) == 1

    resp = client.post("/api/profiles/import", json={"payload": backup, "name": "Из бэкапа"})
    assert resp.status_code == 200
    squad = client.get("/api/squad").json()["squad"]
    assert len(squad["player_ids"]) == 15
    assert [c for c in client.get("/api/chips").json()["chips"]
            if c["code"] == "free_hit"][0]["status"] == "used"


# ---------------------------------------------------------------- backup
def test_backup_lists_all_profiles(client):
    client.post("/api/profiles", json={"name": "Вторая", "copy_from": _active_id(client)})
    resp = client.get("/api/backup")
    assert resp.status_code == 200
    assert "attachment" in resp.headers["content-disposition"]
    payload = resp.json()
    assert payload["format"] == "fpl-helper-backup"
    assert len(payload["profiles"]) == 2
    assert [p["profile"]["name"] for p in payload["profiles"]] != []
    boot = client.get("/api/bootstrap").json()
    assert payload["active_snapshot_id"] == boot["snapshot"]["id"]
    assert all("chips" in p and "settings" in p and "squad" in p for p in payload["profiles"])


# ------------------------------------------------------------- migration
def test_legacy_database_is_migrated(tmp_path, monkeypatch):
    """Databases created before profiles existed keep their data."""
    import sqlite3

    path = tmp_path / "legacy.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE squad (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
        CREATE TABLE chips (
            chip TEXT NOT NULL, period INTEGER NOT NULL, status TEXT NOT NULL,
            gameweek INTEGER, note TEXT, updated_at TEXT NOT NULL,
            PRIMARY KEY (chip, period)
        );
        """
    )
    conn.execute("INSERT INTO settings(key, value) VALUES('bank', '2.4')")
    conn.execute("INSERT INTO settings(key, value) VALUES('free_transfers', '2')")
    conn.execute("INSERT INTO settings(key, value) VALUES('active_snapshot_id', '1')")
    conn.execute(
        "INSERT INTO squad(id, data) VALUES(1, ?)",
        (json.dumps({"player_ids": [10, 11, 12], "captain_id": 10, "vice_id": 11,
                     "bank": 2.4, "free_transfers": 2, "purchase_prices": {},
                     "is_demo": False}),),
    )
    conn.execute(
        "INSERT INTO chips VALUES('bench_boost', 1, 'used', 9, NULL, '2026-01-01T00:00:00+00:00')"
    )
    conn.commit()
    conn.close()

    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db()

    profiles = db.list_profiles()
    assert len(profiles) == 1
    profile = profiles[0]
    assert profile["active"] is True
    assert profile["name"] == db.DEFAULT_PROFILE_NAME
    assert profile["squad_size"] == 3

    squad = db.get_squad()
    assert squad["player_ids"] == [10, 11, 12]
    assert squad["captain_id"] == 10
    assert squad["bank"] == 2.4

    settings = db.get_settings()
    assert settings["free_transfers"] == 2
    assert db.get_active_snapshot_id() == 1

    chips = db.list_chips()
    assert [c["chip"] for c in chips if c["status"] == "used"] == ["bench_boost"]

    # a second init must not duplicate anything
    db.init_db()
    assert len(db.list_profiles()) == 1


def test_legacy_squad_becomes_profile_data(tmp_path, monkeypatch):
    import sqlite3

    path = tmp_path / "legacy2.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE squad (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
        """
    )
    conn.execute("INSERT INTO squad(id, data) VALUES(1, ?)",
                 (json.dumps({"player_ids": [4, 5], "bank": 0.5}),))
    conn.commit()
    conn.close()

    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db()
    assert db.list_profiles()[0]["squad_size"] == 2
    assert db.get_squad()["bank"] == 0.5
    assert db.get_settings()["free_transfers"] == 1


@pytest.mark.parametrize("name", ["Моя команда", "Team #1 / 2026", "ФК «Рига»"])
def test_names_survive_roundtrip(client, name):
    payload = client.get(f"/api/profiles/{_active_id(client)}/export").json()
    payload["profile"]["name"] = name
    data = client.post("/api/profiles/import", json={"payload": payload}).json()
    assert data["imported"]["name"] == name
    assert name in [p["name"] for p in data["profiles"]]
