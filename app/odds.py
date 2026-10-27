"""Betting-odds based difficulty for the next match.

The manager enters ONE coefficient per club (decimal 1X2 win odds by default,
or a ready attack multiplier). It is converted into a team attack/defence
multiplier and then distributed across that club's players in proportion to
their expected goal involvement, instead of being applied uniformly.
"""

from __future__ import annotations

import math
import re
from typing import Any

# Implied win probability of a "neutral" side; corresponds to decimal odds ~2.78.
NEUTRAL_PROB = 0.36
LOGIT_NEUTRAL = math.log(NEUTRAL_PROB / (1 - NEUTRAL_PROB))
ODDS_SENSITIVITY = 0.30          # how fast log-odds turn into an xG multiplier
ATTACK_MIN, ATTACK_MAX = 0.55, 2.0

ALIASES = {
    "manutd": "Man Utd", "manunited": "Man Utd", "mufc": "Man Utd",
    "mancity": "Man City", "manchestercity": "Man City", "mci": "Man City",
    "spurs": "Spurs", "tottenham": "Spurs", "thfc": "Spurs",
    "nottmforest": "Nott'm Forest", "nottinghamforest": "Nott'm Forest", "forest": "Nott'm Forest",
    "brighton": "Brighton", "brightonhovealbion": "Brighton",
    "newcastle": "Newcastle", "newcastleunited": "Newcastle",
    "crystalpalace": "Crystal Palace", "palace": "Crystal Palace",
    "astonvilla": "Aston Villa", "villa": "Aston Villa",
    "leedsunited": "Leeds", "leeds": "Leeds",
    "ipswichtown": "Ipswich Town", "ipswich": "Ipswich Town",
    "coventrycity": "Coventry City", "coventry": "Coventry City",
    "hullcity": "Hull City", "hull": "Hull City",
    "sunderland": "Sunderland", "bournemouth": "Bournemouth", "brentford": "Brentford",
    "fulham": "Fulham", "everton": "Everton", "arsenal": "Arsenal", "chelsea": "Chelsea",
    "liverpool": "Liverpool",
}


def _norm(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value).lower())


def resolve_club(token: str, clubs: list[str]) -> str | None:
    """Match a user-typed club name (possibly an abbreviation) to a known club."""
    key = _norm(token)
    if not key:
        return None
    normalised = {_norm(c): c for c in clubs}
    if key in normalised:
        return normalised[key]
    alias = ALIASES.get(key)
    if alias and alias in clubs:
        return alias
    for c in clubs:
        if _norm(c) == _norm(alias or ""):
            return c
    starts = [c for c in clubs if _norm(c).startswith(key) or key.startswith(_norm(c))]
    if len(starts) == 1:
        return starts[0]
    contains = [c for c in clubs if key in _norm(c) or _norm(c) in key]
    if len(contains) == 1:
        return contains[0]
    return None


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def multiplier(value: Any, mode: str, strength: float, defence_weight: float) -> tuple[float, float, float | None]:
    """Return (attack multiplier, xGC multiplier, implied win probability)."""
    if value is None or value == "":
        return 1.0, 1.0, None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 1.0, 1.0, None
    probability = None
    if mode == "direct":
        raw = _clamp(number, 0.4, 2.0)
    else:
        decimal_odds = _clamp(number, 1.01, 30.0)
        probability = _clamp(1.0 / decimal_odds, 0.03, 0.85)
        edge = math.log(probability / (1 - probability)) - LOGIT_NEUTRAL
        raw = math.exp(edge * ODDS_SENSITIVITY)
    raw = _clamp(raw, ATTACK_MIN, ATTACK_MAX)
    attack = _clamp(1.0 + (raw - 1.0) * strength, 0.45, 2.2)
    inverse = 1.0 / raw
    defence = _clamp(1.0 + (inverse - 1.0) * strength * defence_weight, 0.45, 2.0)
    return attack, defence, probability


def implied_probability(value: Any, mode: str) -> float | None:
    if value is None or value == "" or mode == "direct":
        return None
    try:
        return _clamp(1.0 / _clamp(float(value), 1.01, 30.0), 0.03, 0.85)
    except (TypeError, ValueError):
        return None


def clean_odds(values: dict[str, Any], clubs: list[str], mode: str) -> dict[str, float]:
    """Keep only known clubs and plausible numbers."""
    low, high = (1.01, 30.0) if mode == "win" else (0.4, 2.0)
    result: dict[str, float] = {}
    for club, value in (values or {}).items():
        if club not in clubs or value is None or value == "":
            continue
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(number):
            continue
        result[str(club)] = round(_clamp(number, low, high), 3)
    return result


def convert_values(values: dict[str, float], old_mode: str, new_mode: str,
                   strength: float, defence_weight: float) -> dict[str, float]:
    """Keep the meaning of entered numbers when the input mode is switched."""
    if old_mode == new_mode:
        return values
    result: dict[str, float] = {}
    for club, value in (values or {}).items():
        if new_mode == "direct":
            attack, _, _ = multiplier(value, old_mode, strength, defence_weight)
            result[club] = round(attack, 3)
        else:
            raw = _clamp(float(value), ATTACK_MIN, ATTACK_MAX)
            edge = math.log(raw) / ODDS_SENSITIVITY
            logit_p = edge + LOGIT_NEUTRAL
            p = _clamp(1.0 / (1.0 + math.exp(-logit_p)), 0.03, 0.85)
            result[club] = round(1.0 / p, 2)
    return result


_LINE = re.compile(r"^\s*(.+?)[\s;:,\t]+([0-9]+[.,][0-9]+|[0-9]+)\s*$")


def parse_odds_text(text: str, clubs: list[str], mode: str) -> tuple[dict[str, float], list[str]]:
    """Parse a pasted list of 'Club 1.85' lines. Returns (mapping, problems)."""
    parsed: dict[str, float] = {}
    problems: list[str] = []
    for raw_line in str(text or "").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = _LINE.match(line)
        if not match:
            problems.append(f"Не разобрана строка: «{line}»")
            continue
        club = resolve_club(match.group(1), clubs)
        if not club:
            problems.append(f"Неизвестная команда: «{match.group(1).strip()}»")
            continue
        try:
            value = float(match.group(2).replace(",", "."))
        except ValueError:
            problems.append(f"Неверное число: «{line}»")
            continue
        cleaned = clean_odds({club: value}, clubs, mode)
        if club not in cleaned:
            problems.append(f"Коэффициент вне диапазона: «{line}»")
            continue
        parsed[club] = cleaned[club]
    return parsed, problems
