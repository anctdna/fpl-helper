"""Chip planner: when to play Wildcard / Free Hit / Bench Boost / Triple Captain.

FPL hands out two sets of chips per season — one for GW1-19 and one for GW20-38 —
so usage is tracked per (chip, half of the season).

The planner answers three questions:

  1. which chips are still available (stored in SQLite, survives restarts);
  2. how ready every remaining chip is *right now*;
  3. in which gameweek it is worth playing.

Betting coefficients exist only for the next match, so "readiness" is an honest
estimate for the upcoming gameweek; every recommendation names the trigger to
watch instead of pretending to know the rest of the calendar.
"""

from __future__ import annotations

from typing import Any

from .config import CHIPS, CHIP_CRITERIA, SEASON_HALVES
from .odds import multiplier
from .optimizer import optimize

CHIP_BY_CODE = {c["code"]: c for c in CHIPS}


# --------------------------------------------------------------------- helpers
def current_gameweek(settings: dict[str, Any], meta: dict[str, Any]) -> int:
    """Next gameweek: manual override first, otherwise rounds already played + 1."""
    override = int(settings.get("next_gameweek") or 0)
    if 1 <= override <= 38:
        return override
    played = int(meta.get("games_played") or 0)
    return max(1, min(38, played + 1))


def half_for(gameweek: int) -> dict[str, Any]:
    for half in SEASON_HALVES:
        if half["from"] <= gameweek <= half["to"]:
            return half
    return SEASON_HALVES[-1]


def _records(rows: list[dict[str, Any]]) -> dict[tuple[str, int], dict[str, Any]]:
    return {(str(r["chip"]), int(r["period"])): r for r in rows}



def _points(value: float) -> str:
    """Russian plural for 'очко/очка/очков' with a formatted number."""
    text = f"{value:.1f}"
    if not text.endswith(".0"):
        return f"{text} очка"
    n = int(round(value))
    mod100, mod10 = n % 100, n % 10
    if 11 <= mod100 <= 14:
        return f"{text} очков"
    if mod10 == 1:
        return f"{text} очко"
    if 2 <= mod10 <= 4:
        return f"{text} очка"
    return f"{text} очков"


def _rank(value: float, criteria: dict[str, float]) -> tuple[str, int]:
    ready = max(float(criteria["ready"]), 0.01)
    readiness = int(max(0, min(100, round(value / ready * 100))))
    if value >= criteria["ready"]:
        verdict = "use"
    elif value >= criteria["consider"]:
        verdict = "consider"
    else:
        verdict = "wait"
    return verdict, readiness


def _entry(
    code: str,
    *,
    status: str,
    gameweek: int | None,
    verdict: str,
    readiness: int | None,
    value: float | None,
    value_label: str,
    headline: str,
    reasons: list[str],
    metrics: list[dict[str, Any]],
    players: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    chip = CHIP_BY_CODE[code]
    return {
        "code": code,
        "name": chip["name"],
        "short": chip["short"],
        "icon": chip["icon"],
        "desc": chip["desc"],
        "rule": chip["rule"],
        "status": status,
        "gameweek": gameweek,
        "verdict": verdict,
        "readiness": readiness,
        "value": None if value is None else round(float(value), 2),
        "value_label": value_label,
        "headline": headline,
        "reasons": reasons,
        "metrics": metrics,
        "threshold": CHIP_CRITERIA[code],
        "players": players or [],
    }


def _chip_status(records: dict[tuple[str, int], dict[str, Any]], code: str, period: int) -> dict[str, Any]:
    row = records.get((code, period)) or {}
    return {
        "status": row.get("status", "available"),
        "gameweek": row.get("gameweek"),
        "note": row.get("note"),
        "updated_at": row.get("updated_at"),
    }


def _blocked(code: str, status: str, gameweek: int | None, reason: str) -> dict[str, Any]:
    return _entry(
        code, status=status, gameweek=gameweek, verdict="blocked", readiness=None,
        value=None, value_label="—", headline=reason,
        reasons=[reason], metrics=[],
    )


# ------------------------------------------------------------------ evaluation
def evaluate(
    players: list[dict[str, Any]],
    settings: dict[str, Any],
    squad: dict[str, Any],
    missing: list[dict[str, Any]],
    validation: dict[str, Any],
    records: list[dict[str, Any]],
    meta: dict[str, Any],
) -> dict[str, Any]:
    """Full chip report: availability, readiness now, and the suggested gameweek."""
    gameweek = current_gameweek(settings, meta)
    half = half_for(gameweek)
    period = int(half["period"])
    saved = _records(records)
    warnings: list[str] = []
    squad_ok = bool(validation.get("valid"))

    squad_ids = [int(i) for i in squad.get("player_ids", [])]
    by_id = {int(p["player_id"]): p for p in players}
    unavailable = [i for i in squad_ids if i in by_id and float(by_id[i]["availability"]) < 0.5]
    roster = [by_id[i] for i in squad_ids if i in by_id]

    runs: dict[str, dict[str, Any]] = {}
    if squad_ok and players:
        def run(name: str, params: dict[str, Any]) -> None:
            result = optimize(players, settings, squad, params, missing)
            if result.get("status") == "optimal":
                runs[name] = result

        run("lineup", {"mode": "lineup", "horizon": "next"})
        run("wildcard_next", {"mode": "wildcard", "horizon": "next"})
        run("wildcard_balanced", {"mode": "wildcard", "horizon": "balanced"})
        run("transfers", {
            "mode": "transfers",
            "horizon": "balanced",
            "free_transfers": squad.get("free_transfers", 1),
            "max_transfers": settings.get("max_transfers", 5),
            "bank": squad.get("bank", 0),
        })
    elif not players:
        warnings.append("Нет данных игроков — загрузите CSV.")
    else:
        warnings.append("Сначала заполните полный состав из 15 игроков: оценки чипов строятся от него.")

    lineup = runs.get("lineup")
    wildcard_next = runs.get("wildcard_next")
    wildcard_balanced = runs.get("wildcard_balanced")
    transfers = runs.get("transfers")

    entries: list[dict[str, Any]] = []

    # ---------------------------------------------------------- bench boost
    state = _chip_status(saved, "bench_boost", period)
    criteria = CHIP_CRITERIA["bench_boost"]
    if not lineup:
        entries.append(_blocked("bench_boost", state["status"], state["gameweek"],
                                "Нужен полный состав из 15 игроков"))
    else:
        bench = [c for c in lineup["players"] if c["role"] == "bench"]
        bench_ep = sum(float(c["ep_next"]) for c in bench)
        fit = [c for c in bench if float(c["availability"]) >= 0.75]
        verdict, readiness = _rank(bench_ep, criteria)
        reasons = []
        if bench_ep >= criteria["ready"]:
            reasons.append(
                f"Скамейка даёт {_points(bench_ep)} — выше порога {criteria['ready']:.0f}. "
                "Это лучший момент, чтобы включить Bench Boost."
            )
        elif bench_ep >= criteria["consider"]:
            reasons.append(
                f"Скамейка даёт {_points(bench_ep)} — близко к порогу {criteria['ready']:.0f}."
            )
        else:
            reasons.append(
                f"Скамейка даёт {_points(bench_ep)} против порога {criteria['ready']:.0f}. "
                "Обычно запасные приносят 8–10 очков: играть чип рано."
            )
        reasons.append(
            "Все 4 запасных с высокой вероятностью играют."
            if len(fit) == len(bench)
            else f"{len(bench) - len(fit)} из {len(bench)} запасных могут не выйти на поле."
        )
        boosted = [c for c in bench if float(c["availability"]) >= 0.75 and float(c["ep_next"]) > 0]
        if boosted:
            reasons.append("Лучший запасной: " + max(boosted, key=lambda c: c["ep_next"])["name"] + ".")
        entries.append(_entry(
            "bench_boost", status=state["status"], gameweek=state["gameweek"],
            verdict=verdict, readiness=readiness, value=bench_ep,
            value_label=f"Скамейка: {_points(bench_ep)}",
            headline=(f"Играть в GW{gameweek}" if verdict == "use"
                      else f"Цель ≥ {criteria['ready']:.0f} очков — сейчас {bench_ep:.1f}"),
            reasons=reasons,
            metrics=[
                {"label": "Очки скамейки", "value": round(bench_ep, 2)},
                {"label": "Готовы играть", "value": f"{len(fit)} из {len(bench)}"},
                {"label": "Основа с капитаном", "value": round(float(lineup["projected_per_gw"]), 1)},
            ],
            players=[{"id": c["player_id"], "name": c["name"], "position": c["position"],
                      "ep": c["ep_next"], "availability": c["availability"]} for c in bench],
        ))

    # ------------------------------------------------------- triple captain
    state = _chip_status(saved, "triple_captain", period)
    criteria = CHIP_CRITERIA["triple_captain"]
    if not lineup:
        entries.append(_blocked("triple_captain", state["status"], state["gameweek"],
                                "Нужен полный состав из 15 игроков"))
    else:
        starters = [c for c in lineup["players"] if c["role"] == "starter"]
        ranked = sorted(starters, key=lambda c: c["ep_next"], reverse=True)
        captain = next((c for c in ranked if c.get("captain")), ranked[0])
        best = float(captain["ep_next"])
        second = float(ranked[1]["ep_next"]) if len(ranked) > 1 else 0.0
        verdict, readiness = _rank(best, criteria)
        odds_map = settings.get("odds") or {}
        attack, _, probability = multiplier(
            odds_map.get(captain["club"]),
            settings.get("odds_mode", "win"),
            float(settings.get("odds_strength", 1.0)),
            float(settings.get("odds_defence_weight", 0.7)),
        )
        reasons = [
            f"Тройной капитан добавит ещё {_points(best)} сверх обычных двойных."
            if best >= criteria["consider"] else
            f"Прогноз капитана {_points(best)} — ниже порога {criteria['ready']:.0f}: чип подождёт."
        ]
        if captain["club"] in odds_map:
            reasons.append(
                f"{captain['club']}: коэффициент {odds_map[captain['club']]} "
                f"(победа ≈ {probability * 100:.0f}%), множитель атаки ×{attack:.2f}."
            )
        reasons.append(f"Разрыв с вторым лучшим — {_points(best - second)}.")
        entries.append(_entry(
            "triple_captain", status=state["status"], gameweek=state["gameweek"],
            verdict=verdict, readiness=readiness, value=best,
            value_label=f"Капитан: {_points(best)}",
            headline=(f"Играть на {captain['name']} в GW{gameweek}" if verdict == "use"
                      else f"Цель ≥ {criteria['ready']:.0f} очков — сейчас {best:.1f}"),
            reasons=reasons,
            metrics=[
                {"label": "Капитан", "value": captain["name"]},
                {"label": "Прогноз", "value": round(best, 2)},
                {"label": "Второй лучший", "value": round(second, 2)},
                {"label": "Атака клуба", "value": f"×{attack:.2f}" if captain["club"] in odds_map else "нет кф."},
            ],
            players=[{"id": c["player_id"], "name": c["name"], "club": c["club"],
                      "position": c["position"], "ep": c["ep_next"]} for c in ranked[:3]],
        ))

    # ------------------------------------------------------------ free hit
    state = _chip_status(saved, "free_hit", period)
    criteria = CHIP_CRITERIA["free_hit"]
    if not (lineup and wildcard_next):
        entries.append(_blocked("free_hit", state["status"], state["gameweek"],
                                "Нужен полный состав из 15 игроков"))
    else:
        current_xi = float(lineup["projected_per_gw"])
        ideal_xi = float(wildcard_next["projected_per_gw"])
        gain = ideal_xi - current_xi
        verdict, readiness = _rank(gain, criteria)
        reasons = []
        if gain >= criteria["ready"]:
            reasons.append(
                f"Свободный состав на один тур даёт {_points(ideal_xi)} против {current_xi:.1f} "
                f"у текущего — прирост {_points(gain)}. Free Hit окупается сразу."
            )
        elif gain >= criteria["consider"]:
            reasons.append(f"Прирост {_points(gain)} — Free Hit уже близок к выгоде.")
        else:
            reasons.append(
                f"Прирост всего {_points(gain)}: текущий состав почти не уступает идеальному. "
                f"Порог для Free Hit — {criteria['ready']:.0f}."
            )
        if unavailable:
            names = ", ".join(by_id[i]["player_name"] for i in unavailable[:3])
            reasons.append(f"Недоступны или под риском: {len(unavailable)} ({names}).")
        entries.append(_entry(
            "free_hit", status=state["status"], gameweek=state["gameweek"],
            verdict=verdict, readiness=readiness, value=gain,
            value_label=f"Прирост: {gain:+.1f}",
            headline=(f"Играть в GW{gameweek}" if verdict == "use"
                      else f"Цель ≥ {criteria['ready']:.0f} очков прироста — сейчас {gain:+.1f}"),
            reasons=reasons,
            metrics=[
                {"label": "Текущая основа", "value": round(current_xi, 1)},
                {"label": "Идеальная основа", "value": round(ideal_xi, 1)},
                {"label": "Прирост", "value": f"{gain:+.1f}"},
                {"label": "Недоступных", "value": len(unavailable)},
            ],
            players=[{"id": c["player_id"], "name": c["name"], "club": c["club"],
                      "position": c["position"], "ep": c["ep_next"], "is_new": c["is_new"]}
                     for c in wildcard_next["players"] if c["role"] == "starter"][:6],
        ))

    # ------------------------------------------------------------ wildcard
    state = _chip_status(saved, "wildcard", period)
    criteria = CHIP_CRITERIA["wildcard"]
    if not (transfers and wildcard_balanced):
        entries.append(_blocked("wildcard", state["status"], state["gameweek"],
                                "Нужен полный состав из 15 игроков"))
    else:
        plan_points = float(transfers["projected_points"])
        wc_points = float(wildcard_balanced["projected_points"])
        gain = wc_points - plan_points
        verdict, readiness = _rank(gain, criteria)
        reasons = []
        if gain >= criteria["ready"]:
            reasons.append(
                f"Wildcard приносит {_points(wc_points)} против {plan_points:.1f} у плана "
                f"с {transfers['num_transfers']} трансферами — прирост {gain:.1f} за "
                f"{transfers['effective_games']:.1f} тура."
            )
        elif gain >= criteria["consider"]:
            reasons.append(f"Wildcard даёт {gain:+.1f} сверх плана — можно рассмотреть.")
        else:
            reasons.append(
                f"Wildcard даёт всего {gain:+.1f} очка сверх обычных трансферов "
                f"(порог {criteria['ready']:.0f}). Перестраивать состав целиком рано."
            )
        if transfers["hits"]:
            reasons.append(
                f"План требует {transfers['num_transfers']} трансферов и {_points(transfers['hit_cost'])} штрафа."
            )
        if unavailable:
            reasons.append(f"В составе {len(unavailable)} игроков с риском не сыграть.")
        entries.append(_entry(
            "wildcard", status=state["status"], gameweek=state["gameweek"],
            verdict=verdict, readiness=readiness, value=gain,
            value_label=f"Прирост: {gain:+.1f}",
            headline=(f"Играть в GW{gameweek}" if verdict == "use"
                      else f"Цель ≥ {criteria['ready']:.0f} очков прироста — сейчас {gain:+.1f}"),
            reasons=reasons,
            metrics=[
                {"label": "План с трансферами", "value": round(plan_points, 1)},
                {"label": "Wildcard", "value": round(wc_points, 1)},
                {"label": "Прирост", "value": f"{gain:+.1f}"},
                {"label": "Трансферов / штраф", "value": f"{transfers['num_transfers']} / {transfers['hit_cost']:.0f}"},
            ],
            players=[{"id": c["player_id"], "name": c["name"], "club": c["club"],
                      "position": c["position"], "ep": c["ep_next"], "is_new": c["is_new"]}
                     for c in wildcard_balanced["players"] if c["role"] == "starter"][:6],
        ))

    # ------------------------------------------------------- decorated state
    decorated: list[dict[str, Any]] = []
    for entry in entries:
        if entry["status"] == "used":
            entry["verdict"] = "used"
            entry["headline"] = f"Использован в GW{entry['gameweek']}" if entry["gameweek"] else "Использован"
        elif entry["status"] == "planned":
            entry["headline"] = f"Запланирован на GW{entry['gameweek']}" if entry["gameweek"] else "Запланирован"
            if entry["verdict"] not in ("blocked",):
                entry["verdict"] = "planned"
        if entry["status"] == "available" and entry["verdict"] != "blocked":
            if period and half["to"] < gameweek:
                entry["verdict"] = "expired"
                entry["headline"] = "Половина сезона закончилась — чип сгорел"
        decorated.append(entry)
    order = {c["code"]: i for i, c in enumerate(CHIPS)}
    decorated.sort(key=lambda e: order.get(e["code"], 99))

    current = {e["code"]: e for e in decorated}
    halves = []
    for half_def in SEASON_HALVES:
        chips_state = []
        for chip in CHIPS:
            row = _chip_status(saved, chip["code"], int(half_def["period"]))
            chips_state.append({
                "code": chip["code"], "name": chip["name"], "short": chip["short"],
                "status": row["status"], "gameweek": row["gameweek"],
                "active": half_def["period"] == period,
                "past": half_def["to"] < gameweek,
                "future": half_def["from"] > gameweek,
                "readiness": current[chip["code"]]["readiness"] if half_def["period"] == period else None,
                "verdict": current[chip["code"]]["verdict"] if half_def["period"] == period else row["status"],
                "headline": current[chip["code"]]["headline"] if half_def["period"] == period else None,
            })
        halves.append({
            **half_def,
            "is_current": half_def["period"] == period,
            "past": half_def["to"] < gameweek,
            "future": half_def["from"] > gameweek,
            "chips": chips_state,
        })

    available = [e for e in decorated if e["status"] == "available"]
    used_count = sum(1 for e in decorated if e["status"] == "used")
    season_used = sum(1 for r in records if r.get("status") == "used")

    plan = []
    for entry in available:
        if entry["verdict"] in ("use", "consider"):
            plan.append({
                "gameweek": gameweek,
                "chip": entry["code"],
                "name": entry["name"],
                "short": entry["short"],
                "readiness": entry["readiness"],
                "value_label": entry["value_label"],
                "headline": entry["headline"],
                "confidence": "high" if entry["verdict"] == "use" else "medium",
            })
    plan.sort(key=lambda p: (p["confidence"] != "high", -(p["readiness"] or 0)))
    watch = [e for e in available if e["verdict"] == "wait"]

    return {
        "gameweek": gameweek,
        "period": period,
        "period_label": half["label"],
        "period_from": half["from"],
        "period_to": half["to"],
        "chips": decorated,
        "halves": halves,
        "plan": plan,
        "next_action": plan[0] if plan else None,
        "watch": [{"code": e["code"], "name": e["name"], "headline": e["headline"]} for e in watch],
        "summary": {
            "available": len(available),
            "used": used_count,
            "planned": sum(1 for e in decorated if e["status"] == "planned"),
            "total": len(CHIPS),
            "season_used": season_used,
            "season_total": len(CHIPS) * len(SEASON_HALVES),
            "period": period,
            "period_label": half["label"],
        },
        "squad_unavailable": len(unavailable),
        "warnings": warnings,
        "criteria": CHIP_CRITERIA,
    }


def summary_only(records: list[dict[str, Any]], settings: dict[str, Any], meta: dict[str, Any]) -> dict[str, Any]:
    """Cheap chip summary for /api/bootstrap (no optimisation runs)."""
    gameweek = current_gameweek(settings, meta)
    half = half_for(gameweek)
    period = int(half["period"])
    saved = _records(records)

    def state(chip: str, per: int) -> str:
        return (saved.get((chip, per)) or {}).get("status", "available")

    available = [c["code"] for c in CHIPS if state(c["code"], period) == "available"]
    used = [c["code"] for c in CHIPS if state(c["code"], period) == "used"]
    planned = [c["code"] for c in CHIPS if state(c["code"], period) == "planned"]
    return {
        "gameweek": gameweek,
        "period": period,
        "period_label": half["label"],
        "period_to": half["to"],
        "available": available,
        "used": used,
        "planned": planned,
        "available_count": len(available),
        "total": len(CHIPS),
        "season_used": sum(1 for r in records if r.get("status") == "used"),
        "season_total": len(CHIPS) * len(SEASON_HALVES),
        "chips": [
            {
                "code": c["code"], "name": c["name"], "short": c["short"],
                "status": state(c["code"], period),
                "gameweek": (saved.get((c["code"], period)) or {}).get("gameweek"),
            }
            for c in CHIPS
        ],
    }
