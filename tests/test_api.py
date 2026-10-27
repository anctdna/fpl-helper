import io

import pandas as pd


def test_bootstrap_contains_everything_for_the_frontend(client):
    data = client.get("/api/bootstrap").json()
    assert data["snapshot"]["player_count"] == 668
    assert len(data["players"]) == 668
    assert len(data["clubs"]) == 20
    assert data["squad_validation"]["valid"] is True
    assert data["squad"]["is_demo"] is True
    assert {"ep_next", "ep_season", "ep_balanced", "breakdown"} <= set(data["players"][0])
    assert len(data["horizons"]) == 3


def test_optimize_modes_and_export(client):
    for mode, horizon in [("transfers", "next"), ("transfers", "season"),
                          ("wildcard", "balanced"), ("lineup", "next")]:
        r = client.post("/api/optimize", json={"mode": mode, "horizon": horizon})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["status"] == "optimal", body
        assert len(body["players"]) == 15
    csv_response = client.post("/api/export", json={"players": r.json()["players"]})
    assert csv_response.status_code == 200
    assert "Игрок" in csv_response.text


def test_settings_are_validated_and_affect_projections(client):
    before = client.get("/api/bootstrap").json()["players"][0]
    r = client.put("/api/settings", json={
        "w_model": 99,          # out of range -> clamped
        "w_form": 0.0,
        "w_season": 0.0,
        "fdr": {"Arsenal": 1},
    })
    assert r.status_code == 200
    after = client.get("/api/bootstrap").json()
    assert after["settings"]["w_model"] == 1.0
    assert after["settings"]["fdr"]["Arsenal"] == 1
    assert after["players"][0]["ep_next"] != before["ep_next"]
    client.post("/api/settings/reset")


def test_squad_crud_and_validation(client):
    squad = client.get("/api/squad").json()["squad"]
    assert len(squad["player_ids"]) == 15
    broken = client.put("/api/squad", json={"player_ids": squad["player_ids"][:3], "is_demo": False}).json()
    assert broken["validation"]["valid"] is False
    assert broken["validation"]["errors"]
    restored = client.put("/api/squad", json={"player_ids": squad["player_ids"], "is_demo": False}).json()
    assert restored["validation"]["valid"] is True
    assert restored["squad"]["is_demo"] is False


def test_weekly_upload_creates_snapshot_and_diff(client, seed_rows):
    df = pd.DataFrame(seed_rows["rows"])
    # Week 2: one price rise, one form rise, one player leaves the export.
    df.loc[df.index[0], "now_cost"] = float(df.loc[df.index[0], "now_cost"]) + 0.3
    df.loc[df.index[1], "form"] = float(df.loc[df.index[1], "form"]) + 4
    df.loc[df.index[2], "news"] = "Hamstring injury - Unknown return date"
    df = df.iloc[:-1]
    csv_bytes = df.to_csv(index=False).encode("utf-8")

    response = client.post(
        "/api/upload",
        files={"file": ("week2.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["snapshot"]["player_count"] == 667
    assert body["diff"]["price_changes"] >= 1
    assert body["diff"]["price_up"][0]["price"] >= 0.29
    assert len(body["diff"]["departures"]) == 1
    assert len(body["diff"]["news_changes"]) >= 1

    snaps = client.get("/api/snapshots").json()
    assert len(snaps["snapshots"]) == 2
    assert snaps["active_id"] == body["snapshot_id"]
    activate = client.post(f"/api/snapshots/1/activate")
    assert activate.status_code == 200
    assert len(activate.json()["players"]) == 668
    diff = client.get("/api/diff?from_id=1&to_id=2").json()
    assert diff["common"] == 667


def test_bad_upload_is_rejected(client):
    r = client.post("/api/upload", files={"file": ("bad.csv", io.BytesIO(b"a,b,c\n1,2,3\n"), "text/csv")})
    assert r.status_code == 400
    assert "player_id" in r.json()["detail"]


def test_apply_recommendation_updates_squad(client):
    result = client.post("/api/optimize", json={"mode": "wildcard", "horizon": "season"}).json()
    assert result["status"] == "optimal"
    r = client.post("/api/squad/apply", json={
        "player_ids": [p["player_id"] for p in result["players"]],
        "captain_id": result["captain_id"],
        "vice_id": result["vice_id"],
        "bank": result["budget_left"],
        "free_transfers": 1,
    })
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["validation"]["valid"] is True
    assert body["squad"]["is_demo"] is False
    assert len(body["squad"]["player_ids"]) == 15
    assert body["squad"]["captain_id"] == result["captain_id"]
    assert all(v is not None for v in body["squad"]["purchase_prices"].values())


def test_player_detail_has_history(client):
    pid = client.get("/api/bootstrap").json()["players"][0]["player_id"]
    detail = client.get(f"/api/players/{pid}").json()
    assert detail["player"]["player_id"] == pid
    assert len(detail["history"]) == 1
    assert "ep_next" in detail["history"][0]
    assert client.get("/api/players/999999").status_code == 404


def test_odds_endpoints_and_effect_on_optimisation(client):
    report = client.get("/api/odds").json()
    assert report["mode"] == "win"
    assert report["clubs_total"] == 20
    assert report["set_count"] == 0

    baseline = client.post("/api/optimize", json={"mode": "lineup", "horizon": "next"}).json()
    assert baseline["status"] == "optimal"

    text = "Arsenal 1.45\nman city;1,55\nSpurs: 2.40\nSunderland 7.50\nbroken line"
    res = client.post("/api/odds/bulk", json={"text": text, "replace": False})
    assert res.status_code == 200, res.text
    body = res.json()
    assert set(body["matched"]) == {"Arsenal", "Man City", "Spurs", "Sunderland"}
    assert len(body["errors"]) == 1
    assert body["set_count"] == 4

    boot = client.get("/api/bootstrap").json()
    assert boot["odds_info"]["set_count"] == 4
    assert boot["settings"]["odds"]["Arsenal"] == 1.45
    arsenal = next(c for c in boot["odds_info"]["clubs"] if c["club"] == "Arsenal")
    assert arsenal["attack_mult"] > 1.4

    detail = client.get("/api/odds").json()
    club = next(c for c in detail["clubs"] if c["club"] == "Arsenal")
    assert abs(sum(p["share_goals"] for p in club["players"]) - 1.0) < 1e-3
    assert club["delta_goals"] > 0.5

    changed = client.post("/api/optimize", json={"mode": "lineup", "horizon": "next"}).json()
    assert changed["status"] == "optimal"
    assert changed["projected_points"] != baseline["projected_points"]


def test_odds_mode_switch_converts_values_and_reset_clears(client):
    client.put("/api/settings", json={"odds": {"Arsenal": 1.45, "Nowhere FC": 2.0}})
    settings = client.get("/api/bootstrap").json()["settings"]
    assert settings["odds"] == {"Arsenal": 1.45}

    switched = client.put("/api/settings", json={"odds_mode": "direct"}).json()["settings"]
    assert switched["odds_mode"] == "direct"
    assert 1.4 < switched["odds"]["Arsenal"] < 1.6

    report = client.get("/api/odds").json()
    assert report["mode"] == "direct"
    assert next(c for c in report["clubs"] if c["club"] == "Arsenal")["probability"] is None

    client.post("/api/settings/reset")
    after = client.get("/api/bootstrap").json()
    assert after["settings"]["odds"] == {}
    assert after["settings"]["odds_mode"] == "win"
    assert after["odds_info"]["set_count"] == 0


def test_bulk_replace_and_clear(client):
    client.post("/api/odds/bulk", json={"text": "Arsenal 1.45\nSpurs 2.0"})
    res = client.post("/api/odds/bulk", json={"text": "Liverpool 1.90", "replace": True}).json()
    assert res["odds"] == {"Liverpool": 1.9}
    assert res["set_count"] == 1
