from app.chips import current_gameweek, half_for
from app.config import CHIPS, DEFAULT_SETTINGS


def test_gameweek_defaults_to_played_rounds_plus_one():
    assert current_gameweek({}, {"games_played": 7}) == 8
    assert current_gameweek({"next_gameweek": 23}, {"games_played": 7}) == 23
    assert current_gameweek({"next_gameweek": 0}, {"games_played": 0}) == 1
    assert current_gameweek({"next_gameweek": 99}, {"games_played": 10}) == 11
    assert current_gameweek({}, {"games_played": 40}) == 38


def test_half_for_boundaries():
    assert half_for(1)["period"] == 1
    assert half_for(19)["period"] == 1
    assert half_for(20)["period"] == 2
    assert half_for(38)["period"] == 2


def test_chip_report_shape(client):
    report = client.get("/api/chips").json()
    assert report["gameweek"] == 8
    assert report["period"] == 1
    assert [c["code"] for c in report["chips"]] == [c["code"] for c in CHIPS]
    assert report["summary"]["total"] == 4
    assert report["summary"]["available"] == 4
    assert report["summary"]["season_total"] == 8
    for chip in report["chips"]:
        assert chip["status"] == "available"
        assert chip["verdict"] in {"use", "consider", "wait", "blocked"}
        assert chip["value_label"]
        assert chip["reasons"], chip["code"]
        assert isinstance(chip["metrics"], list)
    assert len(report["halves"]) == 2
    assert report["halves"][0]["is_current"] is True
    assert report["halves"][1]["future"] is True


def test_chip_numbers_are_consistent(client):
    """Each chip's value must be computable from the numbers it reports."""
    report = client.get("/api/chips").json()
    by_code = {c["code"]: c for c in report["chips"]}

    bench = by_code["bench_boost"]
    assert bench["metrics"][0]["label"] == "Очки скамейки"
    assert abs(bench["metrics"][0]["value"] - bench["value"]) < 0.01
    assert len(bench["players"]) == 4

    captain = by_code["triple_captain"]
    assert captain["metrics"][1]["value"] == captain["value"]
    assert captain["value"] >= captain["metrics"][2]["value"]

    free_hit = by_code["free_hit"]
    assert abs(free_hit["value"] - (free_hit["metrics"][1]["value"] - free_hit["metrics"][0]["value"])) < 0.2

    wildcard = by_code["wildcard"]
    assert abs(wildcard["value"] - (wildcard["metrics"][1]["value"] - wildcard["metrics"][0]["value"])) < 0.2


def test_marking_chips_used_and_planned_persists(client):
    used = client.put("/api/chips/bench_boost", json={"period": 1, "status": "used", "gameweek": 9}).json()
    bench = next(c for c in used["chips"] if c["code"] == "bench_boost")
    assert bench["status"] == "used" and bench["gameweek"] == 9
    assert bench["verdict"] == "used"
    assert used["summary"]["available"] == 3
    assert used["summary"]["season_used"] == 1

    planned = client.put("/api/chips/triple_captain", json={"period": 1, "status": "planned", "gameweek": 10}).json()
    assert planned["summary"]["planned"] == 1
    assert next(c for c in planned["chips"] if c["code"] == "triple_captain")["verdict"] == "planned"

    boot = client.get("/api/bootstrap").json()
    info = boot["chips_info"]
    assert info["available_count"] == 2
    assert info["season_used"] == 1
    assert [c["short"] for c in info["chips"] if c["status"] == "used"] == ["BB"]

    # Returning a chip makes it available again.
    back = client.put("/api/chips/bench_boost", json={"period": 1, "status": "available"}).json()
    assert back["summary"]["available"] == 3
    assert next(c for c in back["chips"] if c["code"] == "bench_boost")["gameweek"] is None


def test_second_half_is_tracked_independently(client):
    client.put("/api/chips/wildcard", json={"period": 1, "status": "used", "gameweek": 8})
    report = client.get("/api/chips").json()
    halves = {h["period"]: h for h in report["halves"]}
    assert next(c for c in halves[1]["chips"] if c["code"] == "wildcard")["status"] == "used"
    assert next(c for c in halves[2]["chips"] if c["code"] == "wildcard")["status"] == "available"

    # Move to the second half: the first-half chip is spent, the new one is free.
    client.put("/api/settings", json={"next_gameweek": 21})
    report = client.get("/api/chips?force=true").json()
    assert report["period"] == 2
    wildcard = next(c for c in report["chips"] if c["code"] == "wildcard")
    assert wildcard["status"] == "available"
    assert report["summary"]["season_used"] == 1


def test_unused_chip_expires_with_its_half(client):
    client.put("/api/settings", json={"next_gameweek": 21})
    report = client.get("/api/chips").json()
    halves = {h["period"]: h for h in report["halves"]}
    assert halves[1]["past"] is True
    assert all(not h["chips"][0]["active"] for h in [halves[1]])


def test_chip_validation(client):
    assert client.put("/api/chips/wildcard", json={"period": 3, "status": "used"}).status_code == 400
    assert client.put("/api/chips/wildcard", json={"period": 1, "status": "nonsense"}).status_code == 400
    assert client.put("/api/chips/nope", json={"period": 1, "status": "used"}).status_code == 404
    # Missing gameweek falls back to the current one.
    result = client.put("/api/chips/free_hit", json={"period": 1, "status": "used"}).json()
    assert next(c for c in result["chips"] if c["code"] == "free_hit")["gameweek"] == 8


def test_reset_clears_everything(client):
    client.put("/api/chips/wildcard", json={"period": 1, "status": "used", "gameweek": 8})
    client.put("/api/chips/wildcard", json={"period": 2, "status": "planned", "gameweek": 25})
    report = client.post("/api/chips/reset").json()
    assert report["summary"]["season_used"] == 0
    assert report["summary"]["available"] == 4
    assert all(c["status"] == "available" for c in report["chips"])


def test_incomplete_squad_is_explained_not_crashed(client):
    squad = client.get("/api/squad").json()["squad"]
    client.put("/api/squad", json={"player_ids": squad["player_ids"][:5], "is_demo": False})
    report = client.get("/api/chips?force=true").json()
    assert report["warnings"]
    assert all(c["verdict"] == "blocked" for c in report["chips"])
    assert all(c["status"] == "available" for c in report["chips"])


def test_odds_reach_the_captain_recommendation(client):
    """Triple Captain must react to betting coefficients for the captain's club."""
    before = client.get("/api/chips?force=true").json()
    captain_before = next(c for c in before["chips"] if c["code"] == "triple_captain")

    squad_ids = client.get("/api/squad").json()["squad"]["player_ids"]
    players = client.get("/api/bootstrap").json()["players"]
    club = next(p["club_name"] for p in players if p["player_id"] == squad_ids[0])
    client.put("/api/settings", json={"odds": {club: 1.2}})

    after = client.get("/api/chips?force=true").json()
    captain_after = next(c for c in after["chips"] if c["code"] == "triple_captain")
    assert "коэффициент" in " ".join(captain_after["reasons"]) or \
           any("Атака клуба" == m["label"] and m["value"].startswith("×") for m in captain_after["metrics"])
    assert captain_after["value_label"]
    assert captain_before["value_label"]
