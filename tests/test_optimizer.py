from collections import Counter

from app.config import DEFAULT_SETTINGS, SQUAD_QUOTA
from app.model import compute_metrics
from app.optimizer import build_demo_squad, optimize, selling_price, validate_squad


def fixture(seed_rows):
    return compute_metrics(seed_rows["rows"], DEFAULT_SETTINGS)[0]


def empty_squad():
    return {"player_ids": [], "captain_id": None, "vice_id": None,
            "bank": 0.0, "free_transfers": 1, "purchase_prices": {}}


def test_wildcard_respects_all_fpl_rules(seed_rows):
    players = fixture(seed_rows)
    result = optimize(players, DEFAULT_SETTINGS, empty_squad(),
                      {"mode": "wildcard", "horizon": "balanced"})
    assert result["status"] == "optimal"
    cards = result["players"]
    assert len(cards) == 15
    assert len([c for c in cards if c["role"] == "starter"]) == 11
    assert Counter(c["position"] for c in cards) == SQUAD_QUOTA
    assert max(Counter(c["club"] for c in cards).values()) <= 3
    assert result["squad_cost"] <= 100.0
    assert sum(1 for c in cards if c["captain"]) == 1
    assert sum(1 for c in cards if c["vice"]) == 1
    assert next(c for c in cards if c["captain"])["role"] == "starter"
    def_count = sum(1 for c in cards if c["role"] == "starter" and c["position"] == "DEF")
    mid_count = sum(1 for c in cards if c["role"] == "starter" and c["position"] == "MID")
    fwd_count = sum(1 for c in cards if c["role"] == "starter" and c["position"] == "FWD")
    assert 3 <= def_count <= 5 and 2 <= mid_count <= 5 and 1 <= fwd_count <= 3
    assert result["formation"] == f"{def_count}-{mid_count}-{fwd_count}"
    assert result["budget_left"] >= -0.01


def test_demo_squad_is_valid_but_not_optimal(seed_rows):
    players = fixture(seed_rows)
    demo = build_demo_squad(players, DEFAULT_SETTINGS, 7)
    assert demo["status"] == "optimal"
    squad = {**empty_squad(), "player_ids": [p["player_id"] for p in demo["players"]]}
    assert validate_squad(squad, players, DEFAULT_SETTINGS)["valid"]
    improved = optimize(players, DEFAULT_SETTINGS, squad, {"mode": "transfers", "horizon": "balanced"})
    assert improved["status"] == "optimal"
    assert improved["gain"] > 0
    assert improved["num_transfers"] > 0


def test_transfer_hits_are_charged_beyond_free_transfers(seed_rows):
    players = fixture(seed_rows)
    # Deliberately weak squad: cheapest available players.
    cheapest = {}
    for p in players:
        cheapest.setdefault(p["position_name"], []).append(p)
    ids = []
    for pos, quota in SQUAD_QUOTA.items():
        ids += [p["player_id"] for p in sorted(cheapest[pos], key=lambda x: x["now_cost"])[:quota]]
    squad = {**empty_squad(), "player_ids": ids}

    no_free = optimize(players, DEFAULT_SETTINGS, squad,
                       {"mode": "transfers", "horizon": "season", "free_transfers": 0, "max_transfers": 5})
    all_free = optimize(players, DEFAULT_SETTINGS, squad,
                        {"mode": "transfers", "horizon": "season", "free_transfers": 5, "max_transfers": 5})
    assert no_free["status"] == "optimal" and all_free["status"] == "optimal"
    assert no_free["num_transfers"] > 0
    assert no_free["hits"] == no_free["num_transfers"]
    assert no_free["hit_cost"] == 4 * no_free["hits"]
    assert all_free["hits"] == 0
    assert all_free["projected_points"] > no_free["projected_points"]


def test_lineup_mode_never_changes_squad(seed_rows):
    players = fixture(seed_rows)
    demo = build_demo_squad(players, DEFAULT_SETTINGS, 7)
    squad = {**empty_squad(), "player_ids": [p["player_id"] for p in demo["players"]]}
    lineup = optimize(players, DEFAULT_SETTINGS, squad, {"mode": "lineup", "horizon": "next"})
    assert lineup["status"] == "optimal"
    assert lineup["num_transfers"] == 0
    assert lineup["hits"] == 0
    assert set(p["player_id"] for p in lineup["players"]) == set(squad["player_ids"])


def test_locked_player_is_kept(seed_rows):
    players = fixture(seed_rows)
    demo = build_demo_squad(players, DEFAULT_SETTINGS, 7)
    squad = {**empty_squad(), "player_ids": [p["player_id"] for p in demo["players"]]}
    locked_id = squad["player_ids"][0]
    settings = {**DEFAULT_SETTINGS, "locked": [locked_id]}
    result = optimize(players, settings, squad,
                      {"mode": "transfers", "horizon": "season", "max_transfers": 5})
    assert result["status"] == "optimal"
    assert locked_id in [p["player_id"] for p in result["players"]]
    assert all(t["out"]["player_id"] != locked_id for t in result["transfers"] if t["out"])


def test_selling_price_fpl_profit_rule():
    assert selling_price(6.0, 5.0) == 5.5     # half of +1.0 profit
    assert selling_price(5.7, 5.0) == 5.3     # rounded down
    assert selling_price(4.5, 5.0) == 4.5     # a fall is fully absorbed
    assert selling_price(5.3, None) == 5.3    # unknown purchase price
