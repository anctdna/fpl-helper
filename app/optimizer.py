"""Exact squad optimisation with scipy/HiGHS mixed-integer linear programming.

Variables per player: y (in 15-man squad), x (in starting XI), c (captain),
plus one continuous variable t (paid transfers / "hits").

Constraints reproduce official FPL rules:
  * 2 GKP / 5 DEF / 5 MID / 3 FWD, 15 players total
  * 11 starters: exactly 1 GKP, 3-5 DEF, 2-5 MID, 1-3 FWD
  * at most 3 players per club
  * squad value <= bank + sum(selling prices of current squad)
  * every transfer beyond the free ones costs `hit_cost` points
"""

from __future__ import annotations

from collections import Counter
from typing import Any

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import coo_matrix

from .config import (
    HORIZONS,
    MAX_PER_CLUB,
    POSITION_ORDER,
    SQUAD_QUOTA,
    SQUAD_SIZE,
    STARTER_MAX,
    STARTER_MIN,
    STARTERS,
)
from .model import effective_games, ep_field


def selling_price(cost: float, purchase: float | None) -> float:
    """FPL sell price in millions (half of the profit is kept, rounded down)."""
    c = int(round(float(cost) * 10))
    p = int(round(float(purchase if purchase is not None else cost) * 10))
    if c <= p:
        return c / 10.0
    return (p + (c - p) // 2) / 10.0


def validate_squad(
    squad: dict[str, Any], players: list[dict[str, Any]], settings: dict[str, Any]
) -> dict[str, Any]:
    by_id = {int(p["player_id"]): p for p in players}
    ids = [int(i) for i in squad.get("player_ids", [])]
    found = [by_id[i] for i in ids if i in by_id]
    missing = [i for i in ids if i not in by_id]
    counts = Counter(p["position_name"] for p in found)
    clubs = Counter(p["club_name"] for p in found)
    limit = int(settings.get("max_per_club", MAX_PER_CLUB))
    cost = round(sum(float(p["now_cost"]) for p in found), 1)
    bank = float(squad.get("bank", 0))
    errors: list[str] = []
    warnings: list[str] = []

    if len(ids) != SQUAD_SIZE:
        errors.append(f"В составе {len(ids)} из {SQUAD_SIZE} игроков.")
    for pos in POSITION_ORDER:
        if counts.get(pos, 0) != SQUAD_QUOTA[pos]:
            errors.append(
                f"{pos}: {counts.get(pos, 0)} из {SQUAD_QUOTA[pos]} игроков."
            )
    for club, count in clubs.items():
        if count > limit:
            errors.append(f"Клуб {club}: {count} игроков (лимит {limit}).")
    if missing:
        errors.append(
            f"{len(missing)} игрок(ов) состава отсутствуют в текущей загрузке CSV."
        )
    captain = squad.get("captain_id")
    if captain and int(captain) not in ids:
        warnings.append("Капитан не входит в состав.")
    return {
        "valid": not errors and len(ids) == SQUAD_SIZE,
        "errors": errors,
        "warnings": warnings,
        "counts": {pos: counts.get(pos, 0) for pos in POSITION_ORDER},
        "quota": SQUAD_QUOTA,
        "clubs": dict(clubs),
        "cost": cost,
        "bank": bank,
        "team_value": round(cost + bank, 1),
        "missing": missing,
        "size": len(ids),
    }


class MILPResult:
    def __init__(self, status: str, message: str, values: np.ndarray | None = None):
        self.status = status
        self.message = message
        self.values = values


def _solve(
    score: np.ndarray,
    positions: np.ndarray,
    clubs: np.ndarray,
    costs_t: np.ndarray,
    current_idx: np.ndarray,
    sell_t: np.ndarray,
    bank_t: int,
    params: dict[str, Any],
    settings: dict[str, Any],
    locked_idx: np.ndarray,
    banned_idx: np.ndarray,
    mode: str,
    time_limit: float = 25.0,
) -> MILPResult:
    n = len(score)
    nvars = 3 * n + 1
    t_index = 3 * n
    bench_weight = float(params["bench_weight"])
    hit_cost = float(params["hit_cost"])

    # Objective (milp minimises, so negate everything we want to maximise).
    c = np.zeros(nvars)
    c[0:n] = -bench_weight * score                  # y: bench contribution
    c[n:2 * n] = -(1.0 - bench_weight) * score      # x: playing contribution
    c[2 * n:3 * n] = -score                         # c: captain scores twice
    c[t_index] = hit_cost                           # paid transfers

    lower = np.zeros(nvars)
    upper = np.ones(nvars)
    upper[t_index] = SQUAD_SIZE
    integrality = np.ones(nvars)
    integrality[t_index] = 0

    # Bounds encode must-keep / must-avoid / fixed-lineup choices.
    if mode == "lineup":
        upper[0:n] = 0.0
        upper[current_idx] = 1.0
        lower[current_idx] = 1.0
    else:
        upper[locked_idx] = 1.0
        lower[locked_idx] = 1.0
        upper[banned_idx] = 0.0

    rows: list[int] = []
    cols: list[int] = []
    data: list[float] = []
    lb: list[float] = []
    ub: list[float] = []

    def add(coeffs: dict[int, float], low: float, high: float) -> None:
        r = len(lb)
        for j, value in coeffs.items():
            if value:
                rows.append(r)
                cols.append(j)
                data.append(float(value))
        lb.append(low)
        ub.append(high)

    y_all = {int(i): 1.0 for i in range(n)}
    add(y_all, SQUAD_SIZE, SQUAD_SIZE)
    for pos, quota in SQUAD_QUOTA.items():
        idx = np.where(positions == pos)[0]
        add({int(i): 1.0 for i in idx}, quota, quota)

    add({int(n + i): 1.0 for i in range(n)}, STARTERS, STARTERS)
    for pos in POSITION_ORDER:
        idx = np.where(positions == pos)[0]
        add({int(n + i): 1.0 for i in idx}, STARTER_MIN[pos], STARTER_MAX[pos])
    add({int(2 * n + i): 1.0 for i in range(n)}, 1, 1)

    # x <= y and c <= x
    for i in range(n):
        add({int(n + i): 1.0, int(i): -1.0}, -np.inf, 0.0)
        add({int(2 * n + i): 1.0, int(n + i): -1.0}, -np.inf, 0.0)

    limit = int(settings.get("max_per_club", MAX_PER_CLUB))
    for club in np.unique(clubs):
        idx = np.where(clubs == club)[0]
        add({int(i): 1.0 for i in idx}, -np.inf, limit)

    if mode != "lineup":
        # sum(cost of incoming) <= bank + sum(sell price of outgoing)
        coeff: dict[int, float] = {}
        current_set = set(int(i) for i in current_idx)
        for i in range(n):
            coeff[int(i)] = float(sell_t[i] if i in current_set else costs_t[i])
        add(coeff, -np.inf, float(bank_t + int(np.sum(sell_t))))
        if params.get("max_transfers") is not None:
            incoming = [i for i in range(n) if i not in current_set]
            add({int(i): 1.0 for i in incoming}, -np.inf, int(params["max_transfers"]))
    else:
        add({t_index: 1.0}, 0.0, 0.0)

    if mode == "transfers":
        # t >= transfers - free_transfers, transfers = 15 - sum(y over current)
        hit_row = {t_index: 1.0}
        for i in current_idx:
            hit_row[int(i)] = 1.0
        add(hit_row, SQUAD_SIZE - int(params["free_transfers"]), np.inf)
    else:
        add({t_index: 1.0}, 0.0, 0.0)

    matrix = coo_matrix((data, (rows, cols)), shape=(len(lb), nvars)).tocsr()
    constraints = LinearConstraint(matrix, np.array(lb), np.array(ub))
    result = milp(
        c=c,
        integrality=integrality,
        bounds=Bounds(lower, upper),
        constraints=constraints,
        options={"time_limit": time_limit, "mip_rel_gap": 1e-7},
    )
    if result.x is None or not result.success:
        return MILPResult("infeasible", str(result.message))
    return MILPResult("optimal", str(result.message), result.x)


def _objective(value: np.ndarray, score: np.ndarray, bench_weight: float, hit_cost: float) -> float:
    n = len(score)
    y = value[:n]
    x = value[n:2 * n]
    cap = value[2 * n:3 * n]
    t = value[3 * n]
    return float(
        np.dot(score, x)
        + bench_weight * np.dot(score, y - x)
        + np.dot(score, cap)
        - hit_cost * t
    )


def _formation(counts: Counter) -> str:
    return f"{counts['DEF']}-{counts['MID']}-{counts['FWD']}"


def _player_card(p: dict[str, Any], score: float, role: str, is_new: bool, captain: bool, vice: bool) -> dict[str, Any]:
    return {
        "player_id": int(p["player_id"]),
        "name": p["player_name"],
        "club": p["club_name"],
        "position": p["position_name"],
        "cost": float(p["now_cost"]),
        "ep_next": round(float(p["ep_next"]), 2),
        "ep_season": round(float(p["ep_season"]), 2),
        "ep_balanced": round(float(p["ep_balanced"]), 2),
        "ep": round(score, 2),
        "form": float(p["form"]),
        "availability": round(float(p["availability"]), 2),
        "selected_by_percent": float(p["selected_by_percent"]),
        "news": p.get("news") or "",
        "tags": p.get("tags", []),
        "role": role,
        "is_new": is_new,
        "captain": captain,
        "vice": vice,
    }


def optimize(
    players: list[dict[str, Any]],
    settings: dict[str, Any],
    squad: dict[str, Any],
    params: dict[str, Any],
    missing_squad: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    missing_squad = missing_squad or []
    horizon = params.get("horizon") or settings.get("horizon", "balanced")
    if horizon not in HORIZONS:
        horizon = "balanced"
    mode = params.get("mode", "transfers")
    notes: list[str] = []

    squad_ids = [int(i) for i in squad.get("player_ids", [])]
    by_id = {int(p["player_id"]): p for p in players}
    current_in_data = [i for i in squad_ids if i in by_id]
    squad_complete = len(squad_ids) == SQUAD_SIZE and len(squad_ids) == len(current_in_data)
    if not squad_complete and mode != "wildcard":
        notes.append(
            "Состав неполный или содержит игроков, которых нет в загрузке — "
            "показан оптимальный набор с нуля (режим Wildcard)."
        )
        mode = "wildcard"
    if mode == "lineup" and not squad_complete:
        notes.append("Для расчёта стартового состава нужен полный состав из 15 игроков.")
        mode = "wildcard"

    ep_col = ep_field(horizon)
    games = effective_games(horizon, float(settings.get("discount", 0.9)))
    score = np.array([float(p[ep_col]) for p in players], dtype=float) * games
    positions = np.array([p["position_name"] for p in players])
    clubs = np.array([p["club_name"] for p in players])
    costs_t = np.array([int(round(float(p["now_cost"]) * 10)) for p in players], dtype=int)
    index_of = {int(p["player_id"]): i for i, p in enumerate(players)}

    current_idx = np.array([index_of[i] for i in current_in_data], dtype=int)
    purchase = squad.get("purchase_prices", {}) or {}
    sell_prices = np.zeros(len(players), dtype=int)
    for i in current_idx:
        pid = int(players[i]["player_id"])
        sell_prices[i] = int(round(
            selling_price(float(players[i]["now_cost"]), purchase.get(str(pid))) * 10
        ))
    # Players from the saved squad that vanished from this CSV are forced sales.
    forced_sale_total = 0
    for item in missing_squad:
        forced_sale_total += int(round(
            selling_price(float(item.get("cost", 4.0)), purchase.get(str(item["player_id"]))) * 10
        ))

    bank = float(params.get("bank", squad.get("bank", settings.get("bank", 0.0))))
    bank_t = int(round(bank * 10)) + forced_sale_total
    # sells of current players (present in the data) are added inside _solve.
    free_transfers = max(0, min(5, int(params.get("free_transfers", squad.get("free_transfers", 1)))))
    max_transfers = max(0, min(SQUAD_SIZE, int(params.get("max_transfers", settings.get("max_transfers", 5)))))
    locked = [int(i) for i in (params.get("locked") or settings.get("locked") or [])]
    banned = [int(i) for i in (params.get("banned") or settings.get("banned") or [])]
    locked_idx = np.array([index_of[i] for i in locked if i in index_of], dtype=int)
    banned_idx = np.array([index_of[i] for i in banned if i in index_of], dtype=int)
    # Locked players can only be locked if they are actually in the current squad.
    locked_idx = np.array([i for i in locked_idx if i in set(current_idx.tolist())], dtype=int)

    solver_params = {
        "bench_weight": float(params.get("bench_weight", settings.get("bench_weight", 0.06))),
        "hit_cost": float(params.get("hit_cost", settings.get("hit_cost", 4.0))),
        "free_transfers": free_transfers,
        "max_transfers": max_transfers if mode == "transfers" else None,
    }

    if mode == "wildcard" and not current_in_data:
        # No squad at all: use the manager's declared total budget.
        bank_t = int(round(float(settings.get("wildcard_budget", 100.0)) * 10))
        sell_prices = np.zeros(len(players), dtype=int)
        current_idx = np.array([], dtype=int)

    solution = _solve(
        score, positions, clubs, costs_t, current_idx, sell_prices, bank_t,
        solver_params, settings, locked_idx, banned_idx, mode,
    )
    if solution.status != "optimal":
        return {
            "status": "infeasible",
            "message": "Не удалось собрать корректный состав. Проверьте бюджет, лимит клубов и заблокированных игроков.",
            "details": solution.message,
            "notes": notes,
        }

    value = solution.values
    assert value is not None
    n = len(players)
    y = value[:n] > 0.5
    x = value[n:2 * n] > 0.5
    cap = value[2 * n:3 * n] > 0.5
    hits = int(round(value[3 * n]))
    selected = list(np.where(y)[0])
    starters = list(np.where(x)[0])
    captain_idx = int(np.argmax(cap)) if cap.any() else max(starters, key=lambda i: score[i])

    # Baseline: best possible XI/captain with unchanged squad (no transfer cost).
    baseline = None
    if squad_complete and mode != "lineup":
        base_params = dict(solver_params)
        base_params["max_transfers"] = 0
        baseline_sol = _solve(
            score, positions, clubs, costs_t, current_idx, sell_prices, bank_t,
            base_params, settings, np.array([], dtype=int), banned_idx, "transfers",
        )
        if baseline_sol.status == "optimal" and baseline_sol.values is not None:
            baseline = _objective(baseline_sol.values, score, solver_params["bench_weight"], solver_params["hit_cost"])
    if baseline is None:
        baseline_sol = _solve(
            score, positions, clubs, costs_t, current_idx, sell_prices, bank_t,
            solver_params, settings, locked_idx, banned_idx, "lineup" if squad_complete else mode,
        )
        if baseline_sol.status == "optimal" and baseline_sol.values is not None:
            baseline = _objective(baseline_sol.values, score, solver_params["bench_weight"], solver_params["hit_cost"])

    projected = _objective(value, score, solver_params["bench_weight"], solver_params["hit_cost"])
    current_set = set(current_in_data)
    vice_idx = None
    ranked_starters = sorted(starters, key=lambda i: score[i], reverse=True)
    for i in ranked_starters:
        if i != captain_idx:
            vice_idx = i
            break

    cards = []
    for i in selected:
        pid = int(players[i]["player_id"])
        cards.append(_player_card(
            players[i], float(score[i]),
            "starter" if bool(x[i]) else "bench",
            pid not in current_set,
            bool(i == captain_idx),
            bool(i == vice_idx),
        ))
    cards.sort(key=lambda c: (
        0 if c["role"] == "starter" else 1,
        POSITION_ORDER.index(c["position"]) if c["role"] == "starter" else 0,
        -c["ep"] if c["role"] == "starter" else POSITION_ORDER.index(c["position"]),
    ))

    outs = [i for i in current_idx if not y[i]]
    ins = [i for i in selected if int(players[i]["player_id"]) not in current_set]
    transfers = _match_transfers(outs, ins, players, score, solver_params["bench_weight"])

    starters_counts = Counter(positions[i] for i in starters)
    squad_cost = round(sum(float(players[i]["now_cost"]) for i in selected), 1)
    sold_value = round(sum(sell_prices[i] for i in outs) / 10.0 + forced_sale_total / 10.0, 1)
    spent = round(sum(float(players[i]["now_cost"]) for i in ins), 1)
    no_squad = not current_in_data
    budget_source = float(settings.get("wildcard_budget", 100.0)) if no_squad else bank
    budget_left = round(budget_source + sold_value - spent, 2)

    return {
        "status": "optimal",
        "mode": mode,
        "horizon": horizon,
        "horizon_label": HORIZONS[horizon]["label"],
        "effective_games": round(games, 3),
        "ep_field": ep_col,
        "players": cards,
        "formation": _formation(starters_counts),
        "captain_id": int(players[captain_idx]["player_id"]),
        "vice_id": int(players[vice_idx]["player_id"]) if vice_idx is not None else None,
        "transfers": transfers,
        "num_transfers": len(ins),
        "free_transfers": free_transfers,
        "hits": hits,
        "hit_cost": round(hits * solver_params["hit_cost"], 1),
        "projected_points": round(projected, 2),
        "projected_per_gw": round(projected / games, 2),
        "baseline_points": round(baseline, 2) if baseline is not None else None,
        "gain": round(projected - baseline, 2) if baseline is not None else None,
        "squad_cost": squad_cost,
        "budget_left": budget_left,
        "budget_source": budget_source,
        "bank": budget_source,
        "sold_value": sold_value,
        "spent": spent,
        "bench_weight": solver_params["bench_weight"],
        "notes": notes,
        "solver_message": solution.message,
    }


def build_demo_squad(players: list[dict[str, Any]], settings: dict[str, Any], games: int = 1) -> dict[str, Any]:
    """A plausible-but-imperfect example squad: best *past* points, not our forecast.

    This gives the user something meaningful to look at on first launch and
    produces non-empty transfer advice from the forward-looking optimiser.
    """
    retrospective: list[dict[str, Any]] = []
    for p in players:
        q = dict(p)
        past = float(p.get("total_points", 0)) / max(1, games)
        q["ep_next"] = q["ep_season"] = q["ep_balanced"] = past
        retrospective.append(q)
    return optimize(
        retrospective, settings, {"player_ids": []},
        {"mode": "wildcard", "horizon": "next"},
    )


def _match_transfers(
    outs: list[int], ins: list[int], players: list[dict[str, Any]],
    score: np.ndarray, bench_weight: float,
) -> list[dict[str, Any]]:
    """Pair outgoing/incoming players (position quotas guarantee equal counts)."""
    by_pos_out: dict[str, list[int]] = {}
    by_pos_in: dict[str, list[int]] = {}
    for i in outs:
        by_pos_out.setdefault(players[i]["position_name"], []).append(i)
    for i in ins:
        by_pos_in.setdefault(players[i]["position_name"], []).append(i)
    pairs: list[dict[str, Any]] = []
    for pos in POSITION_ORDER:
        out_idx = sorted(by_pos_out.get(pos, []), key=lambda i: float(players[i]["now_cost"]), reverse=True)
        in_idx = sorted(by_pos_in.get(pos, []), key=lambda i: float(players[i]["now_cost"]), reverse=True)
        for out_i, in_i in zip(out_idx, in_idx):
            gain = float(score[in_i] - score[out_i])
            pairs.append({
                "position": pos,
                "out": {
                    "player_id": int(players[out_i]["player_id"]),
                    "name": players[out_i]["player_name"],
                    "club": players[out_i]["club_name"],
                    "cost": float(players[out_i]["now_cost"]),
                    "ep": round(float(score[out_i]), 2),
                    "news": players[out_i].get("news") or "",
                },
                "in": {
                    "player_id": int(players[in_i]["player_id"]),
                    "name": players[in_i]["player_name"],
                    "club": players[in_i]["club_name"],
                    "cost": float(players[in_i]["now_cost"]),
                    "ep": round(float(score[in_i]), 2),
                    "tags": players[in_i].get("tags", []),
                    "form": float(players[in_i]["form"]),
                    "xg90": round(float(players[in_i]["xg90"]), 2),
                    "xa90": round(float(players[in_i]["xa90"]), 2),
                    "availability": round(float(players[in_i]["availability"]), 2),
                },
                "gain": round(gain, 2),
                "cost_delta": round(float(players[in_i]["now_cost"]) - float(players[out_i]["now_cost"]), 1),
            })
    # Replacements for players who disappeared from the export have no "out" leg.
    matched_in = {p["in"]["player_id"] for p in pairs}
    for i in ins:
        pid = int(players[i]["player_id"])
        if pid in matched_in:
            continue
        pairs.append({
            "position": players[i]["position_name"],
            "out": None,
            "in": {
                "player_id": pid,
                "name": players[i]["player_name"],
                "club": players[i]["club_name"],
                "cost": float(players[i]["now_cost"]),
                "ep": round(float(score[i]), 2),
                "tags": players[i].get("tags", []),
                "form": float(players[i]["form"]),
                "xg90": round(float(players[i]["xg90"]), 2),
                "xa90": round(float(players[i]["xa90"]), 2),
                "availability": round(float(players[i]["availability"]), 2),
            },
            "gain": round(float(score[i]), 2),
            "cost_delta": round(float(players[i]["now_cost"]), 1),
        })
    pairs.sort(key=lambda p: p["gain"], reverse=True)
    return pairs
