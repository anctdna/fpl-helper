"""Explainable expected-points model.

The CSV contains season totals and per-90 expected stats. We rebuild what a
player is expected to score in a *future* gameweek using the real FPL scoring
rules applied to expected (xG/xA/xGC) values, then blend that with FPL's own
`form` and `points_per_game`.

Match difficulty has two independent layers:
  * FDR 1..5 — a coarse, manual view of the fixtures over the horizon;
  * betting odds — ONE coefficient per club for the NEXT match only. It is
    converted into team attack/xGC multipliers and the resulting extra goals
    and assists are distributed across that club's players according to their
    expected involvement (xG/xA per 90 × probability of playing).

Every coefficient is exposed in settings so the manager can see and tune what
the optimiser is maximising.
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
from .odds import implied_probability, multiplier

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


# ---------------------------------------------------------------------------
# Shared preprocessing: everything needed by both the projection and the
# betting-odds report lives here.
# ---------------------------------------------------------------------------
def _base_context(rows: list[dict[str, Any]], settings: dict[str, Any]) -> tuple[pd.DataFrame, dict[str, Any]]:
    df = to_frame(rows)
    games = games_played(df)
    n = len(df)
    df["n90"] = df["minutes"] / 90.0
    reference = _reference_date(rows)

    fdr_map = settings.get("fdr") or {}
    fdr = df["club_name"].map(lambda club: float(fdr_map.get(club, 3))).clip(1, 5).to_numpy(dtype=float)
    fdr_strength = float(settings.get("fdr_strength", 1.0))

    starts_ratio = (df["starts"] / max(games, 1)).clip(0, 1.2).to_numpy(dtype=float)
    reliability = np.clip(0.12 + 0.98 * starts_ratio, 0.05, 1.0)
    news_prob = np.array([_news_probability(str(t), reference) for t in df["news"]], dtype=float)
    availability = np.minimum(reliability, news_prob)
    availability = np.where(df["minutes"].to_numpy(dtype=float) <= 0,
                            np.minimum(availability, 0.15), availability)

    xg90 = _shrunk_rate(df, "expected_goals", 1.8)
    xa90 = _shrunk_rate(df, "expected_assists", 1.2)
    saves90 = _shrunk_rate(df, "saves", 8.0)
    dc90 = _shrunk_rate(df, "defensive_contribution", 30.0)
    bonus90 = _shrunk_rate(df, "bonus", 3.0)
    df["_cards"] = (df["yellow_cards"] + 3 * df["red_cards"] + 2 * df["own_goals"]).to_numpy(dtype=float)
    cards90 = _shrunk_rate(df, "_cards", 2.0)

    # xGC is a team property: a robust club median beats noisy per-player values.
    # Exports without the expected column fall back on actually conceded goals.
    has_xgc = any(r.get("expected_goals_conceded") not in (None, "") for r in rows[:10]) \
        and df["expected_goals_conceded"].to_numpy(dtype=float).sum() > 0
    conceded = df["expected_goals_conceded"] if has_xgc else df["goals_conceded"]
    df["_xgc_raw"] = np.clip(
        conceded.to_numpy(dtype=float) / np.maximum(df["n90"].to_numpy(dtype=float), 0.7),
        0.35, 3.5,
    )
    regular = df["minutes"] >= 180
    team_xgc = df[regular].groupby("club_name")["_xgc_raw"].median().to_dict()
    global_xgc = float(np.median(df.loc[regular, "_xgc_raw"])) if regular.any() else 1.4
    xgc90 = df["club_name"].map(lambda club: team_xgc.get(club, global_xgc)).clip(0.35, 3.5).to_numpy(dtype=float)
    if not regular.any():
        xgc90 = np.full(n, 1.4)

    pos = df["position_name"].to_numpy()
    goal_pts = np.array([GOAL_POINTS.get(p, 5) for p in pos], dtype=float)
    cs_pts = np.array([CS_POINTS.get(p, 0) for p in pos], dtype=float)
    is_gk = pos == "GKP"
    is_def = np.isin(pos, ["GKP", "DEF"])
    dc_threshold = np.array([DEF_CONTRIB_THRESHOLD.get(p, 12.0) for p in pos], dtype=float)

    setpiece = np.zeros(n)
    for column, bonus in (("penalties_order", None), ("corners_and_indirect_freekicks_order", 0.12),
                          ("direct_freekicks_order", 0.08)):
        order = df[column].to_numpy(dtype=float)
        if column == "penalties_order":
            setpiece += np.where(order == 1, 0.28, np.where(order == 2, 0.10, 0.0))
        else:
            setpiece += np.where(order == 1, bonus, 0.0)
    setpiece = np.minimum(setpiece, 0.45)

    def parts_for(fdr_scale: float) -> tuple[dict[str, np.ndarray], np.ndarray, np.ndarray]:
        attack_fdr = 1.0 + (3.0 - fdr) * 0.07 * fdr_strength * fdr_scale
        xgc_fdr = np.clip(xgc90 * (1.0 + (fdr - 3.0) * 0.18 * fdr_strength * fdr_scale), 0.25, 4.5)
        p_cs = np.exp(-xgc_fdr)
        parts = {
            "Выход на поле": APPEARANCE_POINTS * availability,
            "Голы (xG)": goal_pts * xg90 * attack_fdr * availability,
            "Ассисты (xA)": ASSIST_POINTS * xa90 * attack_fdr * availability,
            "Сухие матчи": cs_pts * p_cs * availability,
            "Пропущенные": -0.5 * xgc_fdr * availability * is_def,
            "Сейвы": (saves90 / SAVES_PER_POINT) * availability * is_gk,
            "Бонусы": bonus90 * 0.75 * availability,
            "Оборонительный вклад": np.minimum(1.0, dc90 / dc_threshold) * availability,
            "Карточки": -0.45 * cards90 * availability,
            "Стандарты": setpiece * availability,
        }
        return parts, xgc_fdr, p_cs

    parts, xgc_fdr, p_cs = parts_for(1.0)
    parts_season, _, _ = parts_for(0.5)   # FDR is halved for the unknown future fixtures

    ctx = {
        "df": df, "games": games, "n": n, "n90": df["n90"].to_numpy(dtype=float),
        "availability": availability, "reliability": reliability,
        "news_prob": news_prob, "xg90": xg90, "xa90": xa90, "xgc90": xgc90,
        "saves90": saves90, "dc90": dc90, "bonus90": bonus90,
        "pos": pos, "goal_pts": goal_pts, "cs_pts": cs_pts,
        "is_gk": is_gk, "is_def": is_def, "fdr": fdr,
        "parts": parts, "base_ep": np.sum(list(parts.values()), axis=0),
        "base_ep_season": np.sum(list(parts_season.values()), axis=0),
        "xgc_fdr": xgc_fdr, "p_cs": p_cs,
    }
    return df, ctx


# ---------------------------------------------------------------------------
# Betting odds: team coefficient -> per-player expected points adjustment
# ---------------------------------------------------------------------------
def _odds_effects(df: pd.DataFrame, ctx: dict[str, Any], settings: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, list[dict[str, Any]]]:
    n = ctx["n"]
    games = ctx["games"]
    clubs = df["club_name"].to_numpy()
    odds_map = settings.get("odds") or {}
    mode = settings.get("odds_mode", "win")
    strength = float(settings.get("odds_strength", 1.0))
    defence_weight = float(settings.get("odds_defence_weight", 0.7))
    gamma = float(settings.get("odds_concentration", 0.65))

    delta_attack = np.zeros(n)
    delta_defence = np.zeros(n)
    club_info: list[dict[str, Any]] = []

    def allocate(weights: np.ndarray) -> np.ndarray:
        total = weights.sum()
        if total <= 1e-9:
            weights = np.ones_like(weights)
            total = weights.sum()
        share = weights / total
        blended = (1.0 - gamma) / len(share) + gamma * share
        return blended / blended.sum()

    for club in np.unique(clubs):
        idx = np.where(clubs == club)[0]
        value = odds_map.get(club)
        attack, defence, probability = multiplier(value, mode, strength, defence_weight)

        # Baseline team expected goals / assists per match from season totals.
        xg_sum = float(df["expected_goals"].to_numpy(dtype=float)[idx].sum())
        if xg_sum <= 0.01:
            xg_sum = float(df["goals_scored"].to_numpy(dtype=float)[idx].sum())
        xa_sum = float(df["expected_assists"].to_numpy(dtype=float)[idx].sum())
        if xa_sum <= 0.01:
            xa_sum = float(df["assists"].to_numpy(dtype=float)[idx].sum())
        team_xg = max(xg_sum, 0.6 * games) / games
        team_xa = max(xa_sum, 0.4 * games) / games

        eligible = idx[ctx["availability"][idx] > 0.05]
        if eligible.size == 0:
            eligible = idx

        w_goals = allocate(ctx["xg90"][eligible] * ctx["availability"][eligible])
        w_assists = allocate(ctx["xa90"][eligible] * ctx["availability"][eligible])
        delta_goals = team_xg * (attack - 1.0)
        delta_assists = team_xa * (attack - 1.0)
        extra_goals = delta_goals * w_goals
        extra_assists = delta_assists * w_assists
        attack_points = ctx["goal_pts"][eligible] * extra_goals + ASSIST_POINTS * extra_assists

        p_cs_odds = np.exp(-ctx["xgc_fdr"][eligible] * defence)
        cs_points = ctx["cs_pts"][eligible] * (p_cs_odds - ctx["p_cs"][eligible]) * ctx["availability"][eligible]
        conceded_points = (-0.5 * ctx["xgc_fdr"][eligible] * (defence - 1.0)
                           * ctx["availability"][eligible] * ctx["is_def"][eligible])
        defence_points = cs_points + conceded_points

        delta_attack[eligible] = attack_points
        delta_defence[eligible] = defence_points

        per_player = []
        for j, i in enumerate(eligible):
            per_player.append({
                "player_id": int(df["player_id"].iloc[i]),
                "name": str(df["player_name"].iloc[i]),
                "position": str(ctx["pos"][i]),
                "cost": float(df["now_cost"].iloc[i]),
                "availability": round(float(ctx["availability"][i]), 2),
                "share_goals": round(float(w_goals[j]), 4),
                "share_assists": round(float(w_assists[j]), 4),
                "extra_goals": round(float(extra_goals[j]), 3),
                "extra_assists": round(float(extra_assists[j]), 3),
                "attack_points": round(float(attack_points[j]), 3),
                "defence_points": round(float(defence_points[j]), 3),
                "extra_points": round(float(attack_points[j] + defence_points[j]), 3),
            })
        per_player.sort(key=lambda p: p["extra_points"], reverse=True)
        club_info.append({
            "club": str(club),
            "odds": value,
            "probability": round(probability, 4) if probability is not None else None,
            "attack_mult": round(attack, 3),
            "defence_mult": round(defence, 3),
            "xgc_mult": round(defence, 3),
            "team_xg": round(team_xg, 2),
            "team_xa": round(team_xa, 2),
            "delta_goals": round(float(delta_goals), 3),
            "delta_assists": round(float(delta_assists), 3),
            "total_extra_points": round(float(attack_points.sum() + defence_points.sum()), 2),
            "players": per_player,
        })
    club_info.sort(key=lambda c: c["club"])
    return delta_attack, delta_defence, club_info


def odds_report(rows: list[dict[str, Any]], settings: dict[str, Any]) -> dict[str, Any]:
    """Full per-club / per-player breakdown for the odds page."""
    df, ctx = _base_context(rows, settings)
    if df.empty:
        return {"mode": settings.get("odds_mode", "win"), "clubs": [], "clubs_total": 0, "set_count": 0}
    _, _, clubs = _odds_effects(df, ctx, settings)
    mode = settings.get("odds_mode", "win")
    return {
        "mode": mode,
        "clubs": clubs,
        "clubs_total": len(clubs),
        "set_count": sum(1 for c in clubs if c["odds"] is not None),
        "neutral_odds": round(1 / 0.36, 2),
        "settings": {
            "odds_strength": settings.get("odds_strength", 1.0),
            "odds_defence_weight": settings.get("odds_defence_weight", 0.7),
            "odds_concentration": settings.get("odds_concentration", 0.65),
            "odds_future_weight": settings.get("odds_future_weight", 0.2),
            "fdr_strength": settings.get("fdr_strength", 1.0),
            "discount": settings.get("discount", 0.9),
        },
    }


# ---------------------------------------------------------------------------
# Public projection
# ---------------------------------------------------------------------------
def compute_metrics(rows: list[dict[str, Any]], settings: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Return one enriched dict per player plus meta about the model run."""
    df, ctx = _base_context(rows, settings)
    if df.empty:
        return [], {"games_played": 1, "positional_baseline": {}, "odds_clubs": []}

    n = ctx["n"]
    games = ctx["games"]
    delta_attack, delta_defence, club_info = _odds_effects(df, ctx, settings)
    odds_delta = np.clip(delta_attack + delta_defence, -8.0, 10.0)
    parts = dict(ctx["parts"])
    parts["Ставки: атака"] = delta_attack
    parts["Ставки: оборона"] = delta_defence

    ppg_column = df["points_per_game"].to_numpy(dtype=float)
    season_ppg = np.where(ppg_column > 0, ppg_column, df["total_points"].to_numpy(dtype=float) / games)
    form_adj = np.clip(df["form"].to_numpy(dtype=float), 0.0, 12.0)

    positional_baseline: dict[str, float] = {}
    baseline = np.zeros(n)
    regular = ctx["reliability"] >= 0.55
    for p in np.unique(ctx["pos"]):
        mask = (ctx["pos"] == p) & regular
        value = float(np.median(season_ppg[mask])) if mask.any() else float(np.median(season_ppg)) * 0.6
        positional_baseline[str(p)] = round(value, 2)
        baseline[ctx["pos"] == p] = value
    baseline *= ctx["reliability"]

    transfers_in = df["transfers_in_event"].to_numpy(dtype=float)
    positive = transfers_in[transfers_in > 0]
    median_in = float(np.median(positive)) if positive.size else 1.0
    market_signal = np.clip(np.log1p(np.maximum(transfers_in, 0)) / math.log1p(max(median_in, 1.0)) - 1.0, -1.0, 1.0)
    market_bonus = float(settings.get("market_weight", 0.15)) * market_signal * 0.6
    ownership = df["selected_by_percent"].to_numpy(dtype=float)
    differential_bonus = float(settings.get("differential_bias", 0.0)) * (0.5 - np.clip(ownership, 0, 100) / 100.0) * 1.2
    rotation_risk = float(settings.get("rotation_penalty", 0.5)) * ctx["availability"] * (1.0 - ctx["availability"]) * 3.0

    wm, wf, ws = _normalise_weights(
        settings.get("w_model", 0.45), settings.get("w_form", 0.35), settings.get("w_season", 0.20)
    )
    sm, sf, ss = _normalise_weights(
        settings.get("s_model", 0.60), settings.get("s_form", 0.15), settings.get("s_season", 0.25)
    )
    n90 = ctx["n90"]
    weight_next = n90 / (n90 + max(float(settings.get("shrink_next", 2.5)), 1e-6))
    weight_season = n90 / (n90 + max(float(settings.get("shrink_season", 4.0)), 1e-6))

    # Odds are added OUTSIDE the blend: form and season points contain no
    # information about the next opponent, so the bookmaker signal must not be
    # diluted by historical averages.
    ep_next = (weight_next * (wm * ctx["base_ep"] + wf * form_adj + ws * season_ppg)
               + (1 - weight_next) * baseline
               + market_bonus + differential_bonus - rotation_risk
               + odds_delta)

    future_weight = float(settings.get("odds_future_weight", 0.2))
    ep_season = (weight_season * (sm * ctx["base_ep_season"] + sf * form_adj + ss * season_ppg)
                 + (1 - weight_season) * baseline
                 + market_bonus * 0.4 + differential_bonus * 0.4 - rotation_risk * 0.5
                 + odds_delta * future_weight)

    ep_balanced = 0.5 * ep_next + 0.5 * ep_season
    for arr in (ep_next, ep_season, ep_balanced):
        np.clip(arr, 0.0, 20.0, out=arr)

    cost = df["now_cost"].to_numpy(dtype=float)
    df["ep_next"] = ep_next
    df["ep_season"] = ep_season
    df["ep_balanced"] = ep_balanced
    df["ep_model"] = np.clip(ctx["base_ep"] + odds_delta, 0, 20)
    df["value_next"] = ep_next / np.maximum(cost, 0.1)
    df["value_season"] = ep_season / np.maximum(cost, 0.1)
    df["availability"] = ctx["availability"]
    df["xg90"] = ctx["xg90"]
    df["xa90"] = ctx["xa90"]
    df["xgc90"] = ctx["xgc90"]
    df["saves90"] = ctx["saves90"]
    df["dc90"] = ctx["dc90"]
    df["bonus90"] = ctx["bonus90"]
    df["fdr"] = ctx["fdr"]
    df["market_signal"] = market_signal
    df["risk"] = rotation_risk
    df["season_ppg"] = season_ppg
    df["odds_points"] = odds_delta
    df["odds_attack"] = delta_attack
    df["odds_defence"] = delta_defence

    view_columns = MODEL_COLUMNS + [
        "ep_next", "ep_season", "ep_balanced", "ep_model", "value_next",
        "value_season", "availability", "xg90", "xa90", "xgc90", "saves90",
        "dc90", "bonus90", "fdr", "market_signal", "risk", "season_ppg",
        "odds_points", "odds_attack", "odds_defence",
    ]
    records = df[view_columns].to_dict(orient="records")
    result: list[dict[str, Any]] = []
    for i, rec in enumerate(records):
        clean = {k: _safe(v) for k, v in rec.items()}
        clean["breakdown"] = {label: round(float(values[i]), 2) for label, values in parts.items()}
        clean["tags"] = _tags(clean)
        clean["injury"] = _injury_label(str(df["news"].iloc[i]), float(ctx["news_prob"][i]))
        result.append(clean)

    compact_clubs = [{k: c[k] for k in ("club", "odds", "probability", "attack_mult", "defence_mult", "total_extra_points")}
                     for c in club_info]
    meta = {
        "games_played": games,
        "positional_baseline": positional_baseline,
        "weights_next": {"model": round(wm, 3), "form": round(wf, 3), "season": round(ws, 3)},
        "weights_season": {"model": round(sm, 3), "form": round(sf, 3), "season": round(ss, 3)},
        "odds_mode": settings.get("odds_mode", "win"),
        "odds_clubs": compact_clubs,
        "odds_set_count": sum(1 for c in club_info if c["odds"] is not None),
        "odds_clubs_total": len(club_info),
        "odds_future_weight": future_weight,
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
    odds = float(p.get("odds_points", 0))
    if odds >= 0.4:
        tags.append(f"ставки +{odds:.1f}")
    elif odds <= -0.4:
        tags.append(f"ставки {odds:.1f}")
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
