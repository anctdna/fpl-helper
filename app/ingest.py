"""CSV ingestion, schema validation and snapshot-to-snapshot comparison."""

from __future__ import annotations

import hashlib
import io
import math
from datetime import datetime, timezone
from typing import Any

import pandas as pd

from .config import NUMERIC_COLUMNS, REQUIRED_COLUMNS

POSITION_ALIASES = {
    "GKP": "GKP", "GK": "GKP", "GOALKEEPER": "GKP", "ВР": "GKP", "1": "GKP",
    "DEF": "DEF", "DEFENDER": "DEF", "ЗЩ": "DEF", "2": "DEF",
    "MID": "MID", "MIDFIELDER": "MID", "ПЗ": "MID", "3": "MID",
    "FWD": "FWD", "FORWARD": "FWD", "НП": "FWD", "STR": "FWD", "4": "FWD",
}

# Common names for the same fields in other FPL exports.
COLUMN_ALIASES = {
    "web_name": "player_name", "name": "player_name", "full_name": "player_name",
    "team": "club_name", "club": "club_name", "team_name": "club_name",
    "position": "position_name", "element_type": "position_name", "role": "position_name",
    "value": "now_cost", "cost": "now_cost", "price": "now_cost",
    "id": "player_id", "element": "player_id",
}

# Optional columns the projection model benefits from; warn when absent.
USEFUL_COLUMNS = [
    "minutes", "starts", "form", "total_points", "bonus", "expected_goals",
    "expected_assists", "expected_goals_conceded", "saves", "clean_sheets",
    "goals_conceded", "selected_by_percent", "transfers_in_event", "news",
    "expected_goals_per_90", "expected_assists_per_90",
    "expected_goals_conceded_per_90", "defensive_contribution_per_90",
]


def _read_csv(raw: bytes) -> pd.DataFrame:
    last_error: Exception | None = None
    for encoding in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            text = raw.decode(encoding)
            return pd.read_csv(io.StringIO(text), sep=None, engine="python", dtype=str)
        except Exception as exc:  # noqa: BLE001 - try the next codec before giving up
            last_error = exc
            continue
    raise ValueError(f"Не удалось прочитать CSV: {last_error}")


def parse_csv(raw: bytes, filename: str = "upload.csv") -> dict[str, Any]:
    """Return normalised rows plus metadata/warnings; never raises on bad data quietly."""
    df = _read_csv(raw)
    df.columns = [str(c).strip().lower() for c in df.columns]
    warnings: list[str] = []

    renamed = []
    for alias, target in COLUMN_ALIASES.items():
        if target not in df.columns and alias in df.columns:
            df = df.rename(columns={alias: target})
            renamed.append(f"{alias} → {target}")
    if renamed:
        warnings.append("Колонки распознаны по альтернативным именам: " + ", ".join(renamed))

    missing_required = [c for c in REQUIRED_COLUMNS if c not in df.columns]
    if missing_required:
        raise ValueError(
            "В файле отсутствуют обязательные колонки: " + ", ".join(missing_required)
        )
    missing_useful = [c for c in USEFUL_COLUMNS if c not in df.columns]
    if missing_useful:
        warnings.append(
            "Нет дополнительных колонок (прогноз будет точнее с ними): "
            + ", ".join(missing_useful[:12])
            + ("…" if len(missing_useful) > 12 else "")
        )

    for col in NUMERIC_COLUMNS:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce")
    if "news" in df.columns:
        df["news"] = df["news"].fillna("").astype(str).str.strip()
    else:
        df["news"] = ""

    df["player_id"] = pd.to_numeric(df["player_id"], errors="coerce")
    bad_ids = int(df["player_id"].isna().sum())
    if bad_ids:
        warnings.append(f"Пропущено строк без player_id: {bad_ids}")
        df = df[df["player_id"].notna()].copy()
    df["player_id"] = df["player_id"].astype(int)

    duplicates = int(df["player_id"].duplicated().sum())
    if duplicates:
        warnings.append(f"Найдено дубликатов player_id (оставлена последняя запись): {duplicates}")
        df = df.drop_duplicates(subset="player_id", keep="last")

    df["position_name"] = (
        df["position_name"].fillna("").astype(str).str.strip().str.upper().map(POSITION_ALIASES)
    )
    unknown_pos = int(df["position_name"].isna().sum())
    if unknown_pos:
        warnings.append(f"Строк с неизвестной позицией (пропущены): {unknown_pos}")
        df = df[df["position_name"].notna()].copy()

    # FPL API exports now_cost in tenths of a million; the supplied file uses
    # millions. Support both so weekly exports from either source work.
    median_cost = float(pd.to_numeric(df["now_cost"], errors="coerce").median() or 0)
    cost_scaled = False
    if median_cost > 20:
        df["now_cost"] = df["now_cost"] / 10.0
        cost_scaled = True
        warnings.append("Цены переведены из десятых долей миллиона в миллионы (например, 53 → 5.3).")
    df["now_cost"] = pd.to_numeric(df["now_cost"], errors="coerce").fillna(4.0).clip(3.0, 20.0)

    for text_col in ("player_name", "club_name", "first_name", "second_name"):
        if text_col in df.columns:
            df[text_col] = df[text_col].fillna("").astype(str).str.strip()
    df["player_name"] = df.apply(
        lambda r: r["player_name"] or f"{r.get('first_name', '')} {r.get('second_name', '')}".strip()
        or f"Player {r['player_id']}",
        axis=1,
    )
    df["club_name"] = df["club_name"].replace("", "Unknown")

    extracted_at = None
    if "extracted_at" in df.columns:
        values = [str(v) for v in df["extracted_at"].dropna().unique() if str(v).strip()]
        extracted_at = values[0] if values else None

    # Replace NaN/inf with None so JSON serialisation is always valid.
    df = df.where(pd.notnull(df), None)
    rows: list[dict[str, Any]] = []
    for rec in df.to_dict(orient="records"):
        clean: dict[str, Any] = {}
        for key, value in rec.items():
            if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
                clean[key] = None
            elif hasattr(value, "item"):
                clean[key] = value.item()
            else:
                clean[key] = value
        rows.append(clean)

    if len(rows) < 15:
        raise ValueError("В файле слишком мало игроков для построения команды (меньше 15).")

    warnings.append(f"Загружено игроков: {len(rows)}.")
    return {
        "rows": rows,
        "columns": list(df.columns),
        "warnings": warnings,
        "extracted_at": extracted_at,
        "uploaded_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "filename": filename,
        "checksum": hashlib.sha256(raw).hexdigest()[:16],
        "cost_scaled": cost_scaled,
    }


def _num(value: Any) -> float:
    try:
        return float(value) if value is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def compare_snapshots(
    old_rows: list[dict[str, Any]],
    new_rows: list[dict[str, Any]],
    old_label: str = "прошлая загрузка",
    new_label: str = "новая загрузка",
) -> dict[str, Any]:
    """Weekly change report: prices, form, points, news, arrivals/departures."""
    old = {int(r["player_id"]): r for r in old_rows}
    new = {int(r["player_id"]): r for r in new_rows}
    fields = [
        ("now_cost", "price"),
        ("total_points", "points"),
        ("form", "form"),
        ("selected_by_percent", "ownership"),
        ("minutes", "minutes"),
        ("transfers_in_event", "transfers_in"),
    ]
    changes: list[dict[str, Any]] = []
    news_changes: list[dict[str, Any]] = []

    for pid, cur in new.items():
        prev = old.get(pid)
        if prev is None:
            continue
        item: dict[str, Any] = {
            "player_id": pid,
            "name": cur.get("player_name"),
            "club": cur.get("club_name"),
            "position": cur.get("position_name"),
            "now_cost": _num(cur.get("now_cost")),
        }
        diffs: dict[str, float] = {}
        for col, key in fields:
            diffs[key] = round(_num(cur.get(col)) - _num(prev.get(col)), 3)
        item.update(diffs)
        changes.append(item)
        if str(cur.get("news") or "") != str(prev.get("news") or ""):
            news_changes.append({
                "player_id": pid,
                "name": cur.get("player_name"),
                "club": cur.get("club_name"),
                "old_news": prev.get("news") or "—",
                "new_news": cur.get("news") or "—",
            })

    arrivals = [
        {"player_id": pid, "name": r.get("player_name"), "club": r.get("club_name"),
         "position": r.get("position_name"), "now_cost": _num(r.get("now_cost"))}
        for pid, r in new.items() if pid not in old
    ]
    departures = [
        {"player_id": pid, "name": r.get("player_name"), "club": r.get("club_name"),
         "position": r.get("position_name"), "now_cost": _num(r.get("now_cost"))}
        for pid, r in old.items() if pid not in new
    ]

    def top(key: str, reverse: bool) -> list[dict[str, Any]]:
        return sorted(
            [c for c in changes if abs(c[key]) > 1e-9],
            key=lambda c: c[key], reverse=reverse,
        )[:10]

    return {
        "old_label": old_label,
        "new_label": new_label,
        "common": len(changes),
        "arrivals": arrivals,
        "departures": departures,
        "price_up": top("price", True),
        "price_down": top("price", False),
        "form_up": top("form", True),
        "points_up": top("points", True),
        "net_transfers": top("transfers_in", True),
        "news_changes": news_changes,
        "price_changes": sum(1 for c in changes if abs(c["price"]) > 1e-9),
        "players_gained_points": sum(1 for c in changes if c["points"] > 0),
        "total_points_delta": round(sum(c["points"] for c in changes), 1),
    }
