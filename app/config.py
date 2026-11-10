"""FPL domain constants and default (tunable) model settings."""

from __future__ import annotations

# ---------------------------------------------------------------- domain rules
POSITION_LABELS = {
    "GKP": "Вратарь",
    "DEF": "Защитник",
    "MID": "Полузащитник",
    "FWD": "Нападающий",
}
POSITION_SHORT = {"GKP": "ВР", "DEF": "ЗЩ", "MID": "ПЗ", "FWD": "НП"}
POSITION_ORDER = ["GKP", "DEF", "MID", "FWD"]
SQUAD_QUOTA = {"GKP": 2, "DEF": 5, "MID": 5, "FWD": 3}
STARTER_MIN = {"GKP": 1, "DEF": 3, "MID": 2, "FWD": 1}
STARTER_MAX = {"GKP": 1, "DEF": 5, "MID": 5, "FWD": 3}
MAX_PER_CLUB = 3
SQUAD_SIZE = 15
STARTERS = 11

# FPL scoring: goal / clean-sheet values by position.
GOAL_POINTS = {"GKP": 6, "DEF": 6, "MID": 5, "FWD": 4}
CS_POINTS = {"GKP": 4, "DEF": 4, "MID": 1, "FWD": 0}
ASSIST_POINTS = 3
APPEARANCE_POINTS = 2
SAVES_PER_POINT = 3
DEF_CONTRIB_THRESHOLD = {"DEF": 10.0, "MID": 12.0, "FWD": 12.0, "GKP": 999.0}

HORIZONS = {
    "next": {"label": "Следующий тур", "games": 1},
    "balanced": {"label": "Баланс (3 тура)", "games": 3},
    "season": {"label": "Дистанция (6 туров)", "games": 6},
}

# ------------------------------------------------------------------ FPL chips
# Each chip can be played once per half of the season (GW1-19 and GW20-38).
SEASON_HALVES = [
    {"period": 1, "label": "Первая половина", "from": 1, "to": 19},
    {"period": 2, "label": "Вторая половина", "from": 20, "to": 38},
]

CHIPS = [
    {
        "code": "wildcard",
        "name": "Wildcard",
        "short": "WC",
        "icon": "refresh",
        "desc": "Неограниченные трансферы без штрафа. Состав сохраняется после тура.",
        "rule": "Играть, когда состав нужно перестроить целиком: много травм, провал по форме "
                "или смена стратегии перед серией туров.",
    },
    {
        "code": "free_hit",
        "name": "Free Hit",
        "short": "FH",
        "icon": "spark",
        "desc": "Один тур с любым составом, затем команда возвращается к прежней.",
        "rule": "Играть в туре с неудобным календарём или когда половина состава не играет.",
    },
    {
        "code": "bench_boost",
        "name": "Bench Boost",
        "short": "BB",
        "icon": "users",
        "desc": "Очки всех 15 игроков идут в зачёт, включая запасных.",
        "rule": "Играть, когда скамейка реально играет и даёт много очков — обычно в двойном туре.",
    },
    {
        "code": "triple_captain",
        "name": "Triple Captain",
        "short": "TC",
        "icon": "target",
        "desc": "Капитан приносит тройные очки вместо двойных.",
        "rule": "Играть на явном фаворите с лёгким матчем — по коэффициентам ставок это видно лучше всего.",
    },
]

# Thresholds used by the planner (points).
CHIP_CRITERIA = {
    "bench_boost": {"ready": 15.0, "consider": 11.0},
    "triple_captain": {"ready": 8.0, "consider": 6.0},
    "free_hit": {"ready": 15.0, "consider": 9.0},
    "wildcard": {"ready": 20.0, "consider": 11.0},
}

# Columns we require in an uploaded CSV. Everything else is optional and used
# opportunistically, so future FPL exports with a slightly different schema
# keep working.
REQUIRED_COLUMNS = [
    "player_id",
    "player_name",
    "club_name",
    "position_name",
    "now_cost",
]

NUMERIC_COLUMNS = [
    "player_id", "total_points", "event_points", "now_cost", "selected_by_percent",
    "minutes", "goals_scored", "assists", "clean_sheets", "goals_conceded",
    "own_goals", "penalties_saved", "penalties_missed", "yellow_cards", "red_cards",
    "saves", "bonus", "bps", "influence", "creativity", "threat", "ict_index",
    "form", "dreamteam_count", "starts", "tackles",
    "clearances_blocks_interceptions", "recoveries", "defensive_contribution",
    "transfers_in", "transfers_out", "transfers_in_event", "transfers_out_event",
    "cost_change_start", "cost_change_event", "expected_assists",
    "expected_goals", "expected_goal_involvements", "expected_goals_conceded",
    "corners_and_indirect_freekicks_order", "direct_freekicks_order",
    "penalties_order", "expected_goals_per_90", "saves_per_90",
    "expected_assists_per_90", "expected_goal_involvements_per_90",
    "expected_goals_conceded_per_90", "goals_conceded_per_90",
    "defensive_contribution_per_90", "starts_per_90", "clean_sheets_per_90",
    "points_per_game", "value_form", "value_season",
]

DEFAULT_SETTINGS = {
    # model blending (normalised inside the model)
    "w_model": 0.45,
    "w_form": 0.35,
    "w_season": 0.20,
    "s_model": 0.60,
    "s_form": 0.15,
    "s_season": 0.25,
    "shrink_next": 2.5,
    "shrink_season": 4.0,
    "fdr_strength": 1.0,
    # --- betting odds for the NEXT match ---------------------------------
    "odds_mode": "win",          # "win" = decimal 1X2 odds, "direct" = ready multiplier
    "odds": {},                  # club_name -> coefficient
    "odds_strength": 1.0,        # global dial: 0 = ignore odds, 2 = double effect
    "odds_defence_weight": 0.7,  # how strongly the same odds move xGC / clean sheets
    "odds_concentration": 0.65,  # 0 = distribute evenly, 1 = strictly by xG/xA share
    "odds_future_weight": 0.2,   # share of the next match inside the long horizon
    "market_weight": 0.15,
    "differential_bias": 0.0,
    "rotation_penalty": 0.5,
    "bench_weight": 0.06,
    "hit_cost": 4.0,
    "discount": 0.9,
    # manager state
    "bank": 0.0,
    "wildcard_budget": 100.0,
    "free_transfers": 1,
    "max_transfers": 5,
    "horizon": "balanced",
    "next_gameweek": 0,   # 0 = derive from the number of gameweeks already played
    "max_per_club": 3,
    "fdr": {},          # club_name -> 1..5 (3 = neutral)
    "locked": [],       # player_ids that must stay in the squad
    "banned": [],       # player_ids that must never be picked
}

SETTING_RANGES = {
    "w_model": (0.0, 1.0), "w_form": (0.0, 1.0), "w_season": (0.0, 1.0),
    "s_model": (0.0, 1.0), "s_form": (0.0, 1.0), "s_season": (0.0, 1.0),
    "shrink_next": (0.0, 8.0), "shrink_season": (0.0, 10.0),
    "fdr_strength": (0.0, 2.0),
    "odds_strength": (0.0, 2.0), "odds_defence_weight": (0.0, 1.0),
    "odds_concentration": (0.0, 1.0), "odds_future_weight": (0.0, 1.0),
    "market_weight": (0.0, 1.0),
    "differential_bias": (-1.0, 1.0), "rotation_penalty": (0.0, 2.0),
    "bench_weight": (0.0, 0.5), "hit_cost": (0.0, 12.0), "discount": (0.5, 1.0),
    "bank": (0.0, 50.0), "wildcard_budget": (50.0, 200.0),
    "free_transfers": (0, 5), "max_transfers": (0, 15),
    "max_per_club": (1, 5), "next_gameweek": (0, 38),
}
