"""Explainable expected-points model.

The CSV contains season totals and per-90 expected stats. We rebuild what a
player is expected to score in a *future* gameweek using the real FPL scoring
rules applied to expected (xG/xA/xGC) values, then blend that with FPL's own
`form` and `points_per_game`. Every coefficient is exposed in settings so the
manager can see and tune what the optimiser is maximising.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timedelta
from typing import Any

import numpy as np
import pandas as pd

from .config import (
    ASSIST_POINTS,
    APPEARANCE_POINTS,
    CS_POINTS,
    DEF_CONTRIB_THRESHOLD,
    GOAL_POINTS,
    HORIZONS,
    NUMERIC_COLUMNS,
    SAVES_PER_POINT,
)

_PCT = re.compile(r"(\d+)\s*%", re.I)
_DATE_PATTERNS = [
    re.compile(r"Expected back\s+(\d{1,2}\s+\w+)", re.I),
    re.compile(r"(\d{4}-\d{2}-\d{2})"),
]

MODEL_COLUMNS = [
    "player_id", "player_name", "club_name", "position_name", "now_cost",
    "selected_by_percent", "minutes", "starts", "goals_scored", "assists",
    "clean_sheets", "goals_conceded", "saves", "bonus", "bps", "ict_index",
    "form", "total_points", "event_points", "points_per_game", "news",
    "expected_goals", "expected_assists", "expected_goals_conceded",
    "defensive_contribution", "transfers_in_event", "transfers_out_event",
    "cost_change_event", "cost_change_start", "yellow_cards", "red_cards",
    "penalties_order", "corners_and_indirect_freekicks_order",
    "direct_freekicks_order", "dreamteam_count",
]


def to_frame(rows: list[dict[str, Any]]) -> pd.DataFrame:
    df = pd.DataFrame(rows)
    if df.empty:
        return df
    for col in NUMERIC_COLUMNS + MODEL_COLUMNS:
        if col not in df.columns:
            df[col] = 0.0
    for col in NUMERIC_COLUMNS:
        df[col] = pd.to_numeric(df[col], errors="coerce").fillna(0.0)
    for col in ("player_name", "club_name", "position_name", "news"):
        df[col] = df[col].fillna("").astype(str)
    df["player_id"] = pd.to_numeric(df["player_id"], errors="coerce").fillna(0).astype(int)
    df["now_cost"] = df["now_cost"].clip(3.0, 20.0)
    return df


def games_played(df: pd.DataFrame) -> int:
    if df.empty:
        return 1
    return max(1, int(round(float(df["minutes"].max()) / 90.0)))


def _news_probability(news: str, reference: datetime) -> float:
    """Turn FPL injury text into a rough chance of featuring in the next GW."""
    if not news:
        return 1.0
    match = _PCT.search(news)
    if match:
        return min(1.0, max(0.0, int(match.group(1)) / 100.0))
    lowered = news.lower()
    for pattern in _DATE_PATTERNS:
        found = pattern.search(news)
        if found:
            raw = found.group(1)
            parsed = None
            ref_naive = reference.replace(tzinfo=None)
            for fmt in ("%d %b", "%d %B", "%Y-%m-%d"):
                try:
                    candidate = datetime.strptime(raw, fmt)
                    if candidate.year == 1900:
                        candidate = candidate.replace(year=ref_naive.year)
                        if candidate < ref_naive - timedelta(days=180):
                            candidate = candidate.replace(year=ref_naive.year + 1)
                    parsed = candidate
                    break
                except ValueError:
                    continue
            if parsed is not None:
                days = (parsed - ref_naive).days
                return 0.45 if days <= 7 else 0.02
            return 0.02
    if any(word in lowered for word in ("unknown return", "suspended", "joined", "not included", "injury", "illness", "unavailable")):
        return 0.02
    if any(word in lowered for word in ("doubt", "late call", "knock")):
        return 0.55
    return 1.0


def _reference_date(rows: list[dict[str, Any]]) -> datetime:
    from datetime import timezone
    now = datetime.now(timezone.utc)
    for row in rows[:5]:
        value = row.get("extracted_at")
        if value:
            try:
                parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
                return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
            except ValueError:
                continue
    return now


def _shrunk_rate(df: pd.DataFrame, total_col: str, cap: float, k: float = 2.0) -> np.ndarray:
    """Per-90 rate with a floor on the sample and shrinkage to the position median."""
    n90 = df["n90"].to_numpy(dtype=float)
    totals = df[total_col].to_numpy(dtype=float)
    raw = np.clip(totals / np.maximum(n90, 0.7), 0.0, cap)
    result = raw.copy()
    enough = df["minutes"].to_numpy(dtype=float) >= 180
    for pos in df["position_name"].unique():
        mask = (df["position_name"] == pos).to_numpy()
        regulars = mask & enough
        baseline = float(np.median(raw[regulars])) if regulars.any() else float(np.median(raw[mask])) if mask.any() else 0.0
        target = np.clip(baseline, 0.0, cap)
        weight = n90[mask] / (n90[mask] + k)
        result[mask] = weight * raw[mask] + (1.0 - weight) * target
    return result


def _normalise_weights(a: float, b: float, c: float) -> tuple[float, float, float]:
    total = max(1e-6, abs(a) + abs(b) + abs(c))
    return abs(a) / total, abs(b) / total, abs(c) / total


def compute_metrics(rows: list[dict[str, Any]], settings: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Return one enriched dict per player plus meta about the model run."""
    df = to_frame(rows)
    if df.empty:
        return [], {"games_played": 1, "positional_baseline": {}}

    games = games_played(df)
    n = len(df)
    df["n90"] = df["minutes"] / 90.0
    reference = _reference_date(rows)

    fdr_map = settings.get("fdr") or {}
    fdr = df["club_name"].map(lambda club: float(fdr_map.get(club, 3))).clip(1, 5).to_numpy(dtype=float)
    strength = float(settings.get("fdr_strength", 1.0))

    # --- availability -------------------------------------------------------
    starts_ratio = (df["starts"] / max(games, 1)).clip(0, 1.2).to_numpy(dtype=float)
    reliability = np.clip(0.12 + 0.98 * starts_ratio, 0.05, 1.0)
    news_prob = np.array([_news_probability(str(t), reference) for t in df["news"]], dtype=float)
    availability = np.minimum(reliability, news_prob)
    availability = np.where(df["minutes"].to_numpy(dtype=float) <= 0, np.minimum(availability, 0.15), availability)

    # --- underlying rates ---------------------------------------------------
    xg90 = _shrunk_rate(df, "expected_goals", 1.8)
    xa90 = _shrunk_rate(df, "expected_assists", 1.2)
    saves90 = _shrunk_rate(df, "saves", 8.0)
    dc90 = _shrunk_rate(df, "defensive_contribution", 30.0)
    bonus90 = _shrunk_rate(df, "bonus", 3.0)
    card_total = (df["yellow_cards"] + 3 * df["red_cards"] + 2 * df["own_goals"]).to_numpy(dtype=float)
    df["_cards"] = card_total
    cards90 = _shrunk_rate(df, "_cards", 2.0)

    # xGC is a team property: use a robust club median instead of noisy per-player values.
    # Exports without the expected column fall back on actually conceded goals.
    has_xgc = any(
        r.get("expected_goals_conceded") not in (None, "") for r in rows[:10]
    ) and df["expected_goals_conceded"].to_numpy(dtype=float).sum() > 0
    conceded = df["expected_goals_conceded"] if has_xgc else df["goals_conceded"]
    xgc_raw = np.clip(
        conceded.to_numpy(dtype=float) / np.maximum(df["n90"].to_numpy(dtype=float), 0.7),
        0.35, 3.5,
    )
    df["_xgc_raw"] = xgc_raw
    team_xgc = (
        df[df["minutes"] >= 180].groupby("club_name")["_xgc_raw"].median().to_dict()
    )
    global_xgc = float(np.median(xgc_raw[df["minutes"].to_numpy(dtype=float) >= 180])) if (df["minutes"] >= 180).any() else 1.4
    xgc90 = df["club_name"].map(lambda club: team_xgc.get(club, global_xgc)).clip(0.35, 3.5).to_numpy(dtype=float)
    # No conceded-goals data at all: assume a neutral league-average defence.
    if not (df["minutes"] >= 180).any():
        xgc90 = np.full(n, 1.4)

    pos = df["position_name"].to_numpy()
    goal_pts = np.array([GOAL_POINTS.get(p, 5) for p in pos], dtype=float)
    cs_pts = np.array([CS_POINTS.get(p, 0) for p in pos], dtype=float)
    is_gk = pos == "GKP"
    is_def = np.isin(pos, ["GKP", "DEF"])
    dc_threshold = np.array([DEF_CONTRIB_THRESHOLD.get(p, 12.0) for p in pos], dtype=float)

    setpiece = np.zeros(n)
    pens = df["penalties_order"].to_numpy(dtype=float)
    corners = df["corners_and_indirect_freekicks_order"].to_numpy(dtype=float)
    freekicks = df["direct_freekicks_order"].to_numpy(dtype=float)
    setpiece += np.where(pens == 1, 0.28, np.where(pens == 2, 0.10, 0.0))
    setpiece += np.where(corners == 1, 0.12, 0.0)
    setpiece += np.where(freekicks == 1, 0.08, 0.0)
    setpiece = np.minimum(setpiece, 0.45)

    def build_ep(fdr_multiplier: float) -> tuple[np.ndarray, dict[str, np.ndarray]]:
        # Easy fixture (FDR 1) -> more attacking output and fewer goals conceded.
        attack = 1.0 + (3.0 - fdr) * 0.07 * strength * fdr_multiplier
        xgc_adj = xgc90 * (1.0 + (fdr - 3.0) * 0.18 * strength * fdr_multiplier)
        xgc_adj = np.clip(xgc_adj, 0.25, 4.5)
        p_cs = np.exp(-xgc_adj)
        parts = {
            "Выход на поле": APPEARANCE_POINTS * availability,
            "Голы (xG)": goal_pts * xg90 * attack * availability,
            "Ассисты (xA)": ASSIST_POINTS * xa90 * attack * availability,
            "Сухие матчи": cs_pts * p_cs * availability,
            "Пропущенные": -0.5 * xgc_adj * availability * is_def,
            "Сейвы": (saves90 / SAVES_PER_POINT) * availability * is_gk,
            "Бонусы": bonus90 * 0.75 * availability,
            "Оборонительный вклад": np.minimum(1.0, dc90 / dc_threshold) * availability,
            "Карточки": -0.45 * cards90 * availability,
            "Стандарты": setpiece * availability,
        }
        return np.sum(list(parts.values()), axis=0), parts

    ep_model, parts = build_ep(1.0)
    ep_model_season, _ = build_ep(0.5)

    # --- historical performance --------------------------------------------
    ppg_column = df["points_per_game"].to_numpy(dtype=float)
    season_ppg = np.where(ppg_column > 0, ppg_column, df["total_points"].to_numpy(dtype=float) / games)
    form_adj = np.clip(df["form"].to_numpy(dtype=float), 0.0, 12.0)

    positional_baseline: dict[str, float] = {}
    baseline = np.zeros(n)
    regular = (df["starts"].to_numpy(dtype=float) >= games * 0.5)
    for p in np.unique(pos):
        mask = (pos == p) & regular
        value = float(np.median(season_ppg[mask])) if mask.any() else float(np.median(season_ppg)) * 0.6
        positional_baseline[str(p)] = round(value, 2)
        baseline[pos == p] = value
    baseline *= reliability  # a bench player cannot score like a regular starter

    # --- market signals ------------------------------------------------------
    transfers_in = df["transfers_in_event"].to_numpy(dtype=float)
    positive = transfers_in[transfers_in > 0]
    median_in = float(np.median(positive)) if positive.size else 1.0
    market_signal = np.clip(np.log1p(np.maximum(transfers_in, 0)) / math.log1p(max(median_in, 1.0)) - 1.0, -1.0, 1.0)
    market_bonus = float(settings.get("market_weight", 0.15)) * market_signal * 0.6
    ownership = df["selected_by_percent"].to_numpy(dtype=float)
    differential_bonus = float(settings.get("differential_bias", 0.0)) * (0.5 - np.clip(ownership, 0, 100) / 100.0) * 1.2
    rotation_risk = float(settings.get("rotation_penalty", 0.5)) * availability * (1.0 - availability) * 3.0

    wm, wf, ws = _normalise_weights(
        settings.get("w_model", 0.45), settings.get("w_form", 0.35), settings.get("w_season", 0.20)
    )
    sm, sf, ss = _normalise_weights(
        settings.get("s_model", 0.60), settings.get("s_form", 0.15), settings.get("s_season", 0.25)
    )
    shrink_next = float(settings.get("shrink_next", 2.5))
    shrink_season = float(settings.get("shrink_season", 4.0))
    weight_next = df["n90"].to_numpy(dtype=float) / (df["n90"].to_numpy(dtype=float) + max(shrink_next, 1e-6))
    weight_season = df["n90"].to_numpy(dtype=float) / (df["n90"].to_numpy(dtype=float) + max(shrink_season, 1e-6))

    next_raw = wm * ep_model + wf * form_adj + ws * season_ppg
    ep_next = weight_next * next_raw + (1 - weight_next) * baseline
    ep_next += market_bonus + differential_bonus - rotation_risk

    season_raw = sm * ep_model_season + sf * form_adj + ss * season_ppg
    ep_season = weight_season * season_raw + (1 - weight_season) * baseline
    ep_season += market_bonus * 0.4 + differential_bonus * 0.4 - rotation_risk * 0.5

    ep_balanced = 0.5 * ep_next + 0.5 * ep_season
    for arr in (ep_next, ep_season, ep_balanced):
        np.clip(arr, 0.0, 20.0, out=arr)

    cost = df["now_cost"].to_numpy(dtype=float)
    df["ep_next"] = ep_next
    df["ep_season"] = ep_season
    df["ep_balanced"] = ep_balanced
    df["ep_model"] = np.clip(ep_model, 0, 20)
    df["value_next"] = ep_next / np.maximum(cost, 0.1)
    df["value_season"] = ep_season / np.maximum(cost, 0.1)
    df["availability"] = availability
    df["xg90"] = xg90
    df["xa90"] = xa90
    df["xgc90"] = xgc90
    df["saves90"] = saves90
    df["dc90"] = dc90
    df["bonus90"] = bonus90
    df["fdr"] = fdr
    df["market_signal"] = market_signal
    df["risk"] = rotation_risk
    df["season_ppg"] = season_ppg

    view_columns = MODEL_COLUMNS + [
        "ep_next", "ep_season", "ep_balanced", "ep_model", "value_next",
        "value_season", "availability", "xg90", "xa90", "xgc90", "saves90",
        "dc90", "bonus90", "fdr", "market_signal", "risk", "season_ppg",
    ]
    records = df[view_columns].to_dict(orient="records")
    result: list[dict[str, Any]] = []
    for i, rec in enumerate(records):
        clean = {k: (_safe(v)) for k, v in rec.items()}
        clean["breakdown"] = {label: round(float(values[i]), 2) for label, values in parts.items()}
        clean["tags"] = _tags(clean)
        clean["injury"] = _injury_label(str(df["news"].iloc[i]), float(news_prob[i]))
        result.append(clean)

    meta = {
        "games_played": games,
        "positional_baseline": positional_baseline,
        "weights_next": {"model": round(wm, 3), "form": round(wf, 3), "season": round(ws, 3)},
        "weights_season": {"model": round(sm, 3), "form": round(sf, 3), "season": round(ss, 3)},
    }
    return result, meta


def _safe(value: Any) -> Any:
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return 0.0
        return round(value, 4)
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        return _safe(float(value))
    return value


def _injury_label(news: str, probability: float) -> str:
    if not news:
        return "готов"
    if probability >= 0.99:
        return news
    if probability >= 0.6:
        return f"сомнителен ({int(probability * 100)}%) · {news}"
    return f"не сыграет · {news}"


def _tags(p: dict[str, Any]) -> list[str]:
    tags: list[str] = []
    if p["xg90"] >= 0.35:
        tags.append(f"xG/90 {p['xg90']:.2f}")
    if p["xa90"] >= 0.18:
        tags.append(f"xA/90 {p['xa90']:.2f}")
    if float(p["form"]) >= 5:
        tags.append(f"форма {float(p['form']):.1f}")
    if p["position_name"] in ("GKP", "DEF") and p["xgc90"] <= 1.2:
        tags.append(f"xGC/90 {p['xgc90']:.2f}")
    if p["bonus90"] >= 0.8:
        tags.append(f"бонусы/90 {p['bonus90']:.2f}")
    if p["dc90"] >= 9 and p["position_name"] == "DEF":
        tags.append(f"CBIT/90 {p['dc90']:.1f}")
    if p["availability"] >= 0.95 and p["minutes"] >= 450:
        tags.append("железный старт")
    if p["news"]:
        tags.append("новости")
    return tags[:4]


def effective_games(horizon: str, discount: float = 0.9) -> float:
    games = HORIZONS.get(horizon, HORIZONS["balanced"])["games"]
    return float(sum(discount ** k for k in range(games)))


def ep_field(horizon: str) -> str:
    return {"next": "ep_next", "season": "ep_season"}.get(horizon, "ep_balanced")
