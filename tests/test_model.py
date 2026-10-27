import math

from app.config import DEFAULT_SETTINGS
from app.model import compute_metrics, effective_games, ep_field


def test_metrics_are_finite_and_bounded(seed_rows):
    players, meta = compute_metrics(seed_rows["rows"], DEFAULT_SETTINGS)
    assert len(players) == 668
    assert meta["games_played"] == 7
    for p in players:
        for key in ("ep_next", "ep_season", "ep_balanced", "ep_model", "value_next"):
            assert math.isfinite(p[key]), (p["player_name"], key)
            assert 0 <= p[key] <= 20
        assert 0 <= p["availability"] <= 1
        assert set(p["breakdown"]) >= {"Выход на поле", "Голы (xG)", "Сухие матчи"}
        assert p["position_name"] in {"GKP", "DEF", "MID", "FWD"}


def test_injured_players_are_discounted(seed_rows):
    players, _ = compute_metrics(seed_rows["rows"], DEFAULT_SETTINGS)
    injured = [p for p in players if "Unknown return date" in (p["news"] or "")]
    assert injured
    assert all(p["availability"] <= 0.15 for p in injured)
    # A player with a 50% chance should be between fully fit and long-term injured.
    doubts = [p for p in players if "50% chance" in (p["news"] or "")]
    assert doubts
    assert all(p["availability"] <= 0.55 for p in doubts)


def test_weights_change_the_ranking(seed_rows):
    base, _ = compute_metrics(seed_rows["rows"], DEFAULT_SETTINGS)
    form_only = {**DEFAULT_SETTINGS, "w_model": 0.0, "w_form": 1.0, "w_season": 0.0}
    changed, _ = compute_metrics(seed_rows["rows"], form_only)
    a = {p["player_id"]: p["ep_next"] for p in base}
    b = {p["player_id"]: p["ep_next"] for p in changed}
    assert any(abs(a[k] - b[k]) > 0.2 for k in a)


def test_fdr_matters_for_attacking_players(seed_rows):
    rows = seed_rows["rows"]
    clubs = sorted({r["club_name"] for r in rows})
    easy = {**DEFAULT_SETTINGS, "fdr": {clubs[0]: 1}}
    hard = {**DEFAULT_SETTINGS, "fdr": {clubs[0]: 5}}
    a, _ = compute_metrics(rows, easy)
    b, _ = compute_metrics(rows, hard)
    club_players = [p for p in a if p["club_name"] == clubs[0] and p["minutes"] > 200]
    by_id = {p["player_id"]: p for p in b}
    assert club_players
    assert any(p["ep_next"] > by_id[p["player_id"]]["ep_next"] + 0.05 for p in club_players)


def test_horizon_helpers():
    assert effective_games("next") == 1
    assert effective_games("balanced") > effective_games("next")
    assert effective_games("season") > effective_games("balanced")
    assert ep_field("next") == "ep_next"
    assert ep_field("season") == "ep_season"
    assert ep_field("balanced") == "ep_balanced"
