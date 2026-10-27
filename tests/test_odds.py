from app.config import DEFAULT_SETTINGS
from app.model import compute_metrics, odds_report
from app.odds import clean_odds, convert_values, multiplier, parse_odds_text, resolve_club

CLUBS = ["Arsenal", "Man City", "Sunderland", "Spurs", "Nott'm Forest", "Brighton"]


def test_multiplier_from_decimal_odds():
    favourite_attack, favourite_defence, p = multiplier(1.45, "win", 1.0, 0.7)
    outsider_attack, outsider_defence, _ = multiplier(7.0, "win", 1.0, 0.7)
    neutral_attack, neutral_defence, _ = multiplier(2.78, "win", 1.0, 0.7)
    assert p and 0.68 < p < 0.70
    assert favourite_attack > 1.4 and favourite_defence < 0.8
    assert outsider_attack < 0.8 and outsider_defence > 1.2
    assert abs(neutral_attack - 1.0) < 0.02 and abs(neutral_defence - 1.0) < 0.02
    # Zero strength disables the whole layer.
    assert multiplier(1.45, "win", 0.0, 0.7)[:2] == (1.0, 1.0)
    # A missing coefficient is neutral.
    assert multiplier(None, "win", 1.0, 0.7)[:2] == (1.0, 1.0)


def test_direct_multiplier_mode():
    attack, defence, probability = multiplier(1.25, "direct", 1.0, 0.7)
    assert probability is None
    assert abs(attack - 1.25) < 1e-6
    assert defence < 1.0


def test_clean_odds_filters_unknown_clubs_and_values():
    cleaned = clean_odds(
        {"Arsenal": 1.85, "Unknown FC": 2.0, "Spurs": "abc", "Sunderland": 999},
        CLUBS, "win",
    )
    assert cleaned["Arsenal"] == 1.85
    assert "Unknown FC" not in cleaned and "Spurs" not in cleaned
    assert cleaned["Sunderland"] == 30.0
    assert clean_odds({"Arsenal": 99}, CLUBS, "direct")["Arsenal"] == 2.0


def test_mode_conversion_keeps_meaning():
    converted = convert_values({"Arsenal": 1.45}, "win", "direct", 1.0, 0.7)
    assert 1.4 < converted["Arsenal"] < 1.6
    back = convert_values(converted, "direct", "win", 1.0, 0.7)
    assert abs(back["Arsenal"] - 1.45) < 0.05


def test_resolve_club_aliases():
    assert resolve_club("man utd", CLUBS + ["Man Utd"]) == "Man Utd"
    assert resolve_club("Spurs", CLUBS) == "Spurs"
    assert resolve_club("forest", CLUBS) == "Nott'm Forest"
    assert resolve_club("nowhere", CLUBS) is None


def test_parse_odds_text_accepts_several_formats():
    text = """
    # комментарий
    Arsenal 1.85
    man city;1,55
    Spurs: 2.40
    Sunderland 7.50
    broken line
    Unknown FC 2.0
    """
    parsed, problems = parse_odds_text(text, CLUBS + ["Man City"], "win")
    assert parsed["Arsenal"] == 1.85
    assert parsed["Man City"] == 1.55
    assert parsed["Spurs"] == 2.4
    assert parsed["Sunderland"] == 7.5
    assert len(problems) == 2


def test_odds_change_projections_and_are_distributed(seed_rows):
    rows = seed_rows["rows"]
    base, meta = compute_metrics(rows, DEFAULT_SETTINGS)
    assert meta["odds_set_count"] == 0
    assert all(abs(p["odds_points"]) < 1e-9 for p in base)
    assert all("Ставки: атака" in p["breakdown"] for p in base)

    settings = {
        **DEFAULT_SETTINGS,
        "odds": {"Arsenal": 1.30, "Man City": 1.35, "Sunderland": 8.0},
    }
    changed, meta2 = compute_metrics(rows, settings)
    assert meta2["odds_set_count"] == 3
    by_id_before = {p["player_id"]: p for p in base}
    delta = {p["player_id"]: p["ep_next"] - by_id_before[p["player_id"]]["ep_next"] for p in changed}

    arsenal = [p for p in changed if p["club_name"] == "Arsenal"]
    sunderland = [p for p in changed if p["club_name"] == "Sunderland"]
    assert all(delta[p["player_id"]] > 0.2 for p in arsenal if p["minutes"] > 200 and p["availability"] > 0.1)
    assert all(delta[p["player_id"]] < -0.1 for p in sunderland if p["minutes"] > 200 and p["availability"] > 0.1)
    # Long-term injured players are excluded from the allocation.
    injured = [p for p in arsenal if p["availability"] < 0.05]
    assert injured and all(abs(delta[p["player_id"]]) < 1e-6 for p in injured)
    # The odds adjustment is applied on top of the blend, not diluted by it.
    for p in changed:
        assert abs(delta[p["player_id"]] - p["odds_points"]) < 1e-3
    # Players of clubs without a coefficient stay unchanged.
    brighton = [p for p in changed if p["club_name"] == "Brighton"]
    assert all(abs(delta[p["player_id"]]) < 1e-6 for p in brighton)

    # Distribution is not uniform: the biggest xG threat gets a bigger bonus
    # than a low-involvement bench player of the same club.
    regulars = [p for p in arsenal if p["availability"] > 0.8]
    top = max(regulars, key=lambda p: p["odds_points"])
    low = min(regulars, key=lambda p: p["odds_points"])
    assert top["odds_points"] > low["odds_points"] + 0.15
    assert top["xg90"] > low["xg90"]

    # The effect decays on the long horizon because odds cover one match only.
    sample = next(p for p in arsenal if p["availability"] > 0.8 and p["odds_points"] > 0.5)
    season_delta = abs(sample["ep_season"] - by_id_before[sample["player_id"]]["ep_season"])
    next_delta = abs(delta[sample["player_id"]])
    assert 0 < season_delta < next_delta


def test_odds_report_contains_player_allocation(seed_rows):
    settings = {**DEFAULT_SETTINGS, "odds": {"Arsenal": 1.45}}
    report = odds_report(seed_rows["rows"], settings)
    assert report["mode"] == "win" and report["set_count"] == 1
    assert report["clubs_total"] == 20
    arsenal = next(c for c in report["clubs"] if c["club"] == "Arsenal")
    assert arsenal["attack_mult"] > 1.4
    assert arsenal["delta_goals"] > 0.5
    assert len(arsenal["players"]) > 10
    assert abs(sum(p["share_goals"] for p in arsenal["players"]) - 1.0) < 1e-3
    assert arsenal["players"][0]["extra_points"] >= arsenal["players"][-1]["extra_points"]
    absent = next(c for c in report["clubs"] if c["club"] == "Brighton")
    assert absent["attack_mult"] == 1.0 and absent["delta_goals"] == 0.0


def test_future_weight_controls_long_horizon(seed_rows):
    rows = seed_rows["rows"]
    odds = {"Arsenal": 1.30}
    player_id = next(r["player_id"] for r in rows if r["club_name"] == "Arsenal" and r["minutes"] > 400)
    zero, _ = compute_metrics(rows, {**DEFAULT_SETTINGS, "odds": odds, "odds_future_weight": 0.0})
    full, _ = compute_metrics(rows, {**DEFAULT_SETTINGS, "odds": odds, "odds_future_weight": 1.0})
    z = next(p for p in zero if p["player_id"] == player_id)
    f = next(p for p in full if p["player_id"] == player_id)
    assert abs(z["ep_next"] - f["ep_next"]) < 1e-6
    assert f["ep_season"] > z["ep_season"] + 0.1
