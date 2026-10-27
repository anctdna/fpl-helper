"""FPL Helper API + static single-page frontend."""

from __future__ import annotations

import csv
import io
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from . import db, ingest
from .config import (
    HORIZONS,
    POSITION_LABELS,
    POSITION_ORDER,
    SETTING_RANGES,
    SQUAD_QUOTA,
)
from .model import compute_metrics, odds_report
from .odds import clean_odds, convert_values, parse_odds_text
from .optimizer import build_demo_squad, optimize, validate_squad

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
SEED_CSV = ROOT / "data" / "fpl_player_statistics.csv"

@asynccontextmanager
async def lifespan(_app: FastAPI):
    seed_database()
    yield


app = FastAPI(title="FPL Helper", version="1.0.0", docs_url="/api/docs", lifespan=lifespan)


# ------------------------------------------------------------------ helpers
def _settings() -> dict[str, Any]:
    return db.get_settings()


def _players_and_meta(snapshot_id: int | None = None) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = db.load_players(snapshot_id)
    return compute_metrics(rows, _settings())


def _current_snapshot() -> dict[str, Any] | None:
    active = db.get_active_snapshot_id()
    snapshots = db.list_snapshots()
    return next((s for s in snapshots if s["id"] == active), snapshots[0] if snapshots else None)


def _missing_squad_players(squad: dict[str, Any], players: list[dict[str, Any]]) -> list[dict[str, Any]]:
    known = {int(p["player_id"]) for p in players}
    missing = []
    for pid in squad.get("player_ids", []):
        pid = int(pid)
        if pid in known:
            continue
        old = db.find_player_in_any_snapshot(pid)
        missing.append({
            "player_id": pid,
            "name": (old or {}).get("player_name", f"Игрок {pid}"),
            "club": (old or {}).get("club_name", "—"),
            "position": (old or {}).get("position_name", "—"),
            "cost": float((old or {}).get("now_cost", 4.0) or 4.0),
        })
    return missing


def _sanitise_settings(patch: dict[str, Any]) -> dict[str, Any]:
    current = _settings()
    allowed = set(current.keys()) | {"fdr", "locked", "banned", "odds", "odds_mode"}
    raw_keys = ("fdr", "locked", "banned", "horizon", "odds", "odds_mode")
    clean: dict[str, Any] = {}
    for key, value in patch.items():
        if key not in allowed or key == "active_snapshot_id":
            continue
        if key in raw_keys:
            clean[key] = value
            continue
        if key in SETTING_RANGES:
            try:
                low, high = SETTING_RANGES[key]
                value = type(value)(value)
                value = max(low, min(high, value))
                if key in ("free_transfers", "max_transfers", "max_per_club"):
                    value = int(value)
            except (TypeError, ValueError):
                continue
        clean[key] = value

    # Betting odds need their own validation and mode-aware conversion.
    clubs = sorted({p["club_name"] for p in db.load_players()})
    old_mode = current.get("odds_mode", "win")
    new_mode = clean.get("odds_mode", old_mode)
    if new_mode not in ("win", "direct"):
        new_mode = old_mode
    clean["odds_mode"] = new_mode
    if "odds" in clean or new_mode != old_mode:
        raw_odds = clean.get("odds", current.get("odds", {}))
        if "odds" not in clean and new_mode != old_mode:
            raw_odds = convert_values(
                raw_odds, old_mode, new_mode,
                current.get("odds_strength", 1.0), current.get("odds_defence_weight", 0.7),
            )
        clean["odds"] = clean_odds(raw_odds if isinstance(raw_odds, dict) else {}, clubs, new_mode)
    return clean


def seed_database() -> None:
    """First launch: import the bundled CSV and build a clearly-labelled demo squad."""
    db.init_db()
    if not db.list_snapshots() and SEED_CSV.exists():
        parsed = ingest.parse_csv(SEED_CSV.read_bytes(), SEED_CSV.name)
        sid = db.create_snapshot(
            filename=parsed["filename"], uploaded_at=parsed["uploaded_at"],
            extracted_at=parsed["extracted_at"], rows=parsed["rows"],
            columns=parsed["columns"], warnings=parsed["warnings"],
            checksum=parsed["checksum"],
        )
        db.set_active_snapshot_id(sid)
    squad = db.get_squad()
    if squad.get("player_ids"):
        return
    players, meta = _players_and_meta()
    if not players:
        return
    result = build_demo_squad(players, _settings(), meta.get("games_played", 1))
    if result.get("status") != "optimal":
        return
    ids = [p["player_id"] for p in result["players"]]
    db.save_squad({
        "player_ids": ids,
        "captain_id": result["captain_id"],
        "vice_id": result["vice_id"],
        "bank": round(result["budget_left"], 1),
        "free_transfers": 1,
        "purchase_prices": {},
        "is_demo": True,
    })


# --------------------------------------------------------------------- pages
@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"ok": True, "snapshots": len(db.list_snapshots())}


@app.get("/api/bootstrap")
def bootstrap() -> dict[str, Any]:
    players, model_meta = _players_and_meta()
    squad = db.get_squad()
    settings = _settings()
    snapshots = db.list_snapshots()
    validation = validate_squad(squad, players, settings)
    diff = None
    if len(snapshots) >= 2:
        newer = db.load_players(snapshots[0]["id"])
        older = db.load_players(snapshots[1]["id"])
        diff = ingest.compare_snapshots(older, newer, snapshots[1]["filename"], snapshots[0]["filename"])
    active = db.get_active_snapshot_id()
    snapshot = next((s for s in snapshots if s["id"] == active), snapshots[0] if snapshots else None)
    return {
        "snapshot": snapshot,
        "snapshots": snapshots,
        "settings": settings,
        "squad": squad,
        "squad_validation": validation,
        "players": players,
        "model_meta": model_meta,
        "diff": diff,
        "missing_squad_players": _missing_squad_players(squad, players),
        "clubs": sorted({p["club_name"] for p in players}),
        "positions": [{"code": p, "label": POSITION_LABELS[p], "quota": SQUAD_QUOTA[p]} for p in POSITION_ORDER],
        "horizons": [{"code": k, **v} for k, v in HORIZONS.items()],
        "odds_info": {
            "mode": model_meta.get("odds_mode", "win"),
            "set_count": model_meta.get("odds_set_count", 0),
            "clubs_total": model_meta.get("odds_clubs_total", 0),
            "clubs": model_meta.get("odds_clubs", []),
            "future_weight": model_meta.get("odds_future_weight", 0.2),
        },
        "defaults": {"setting_ranges": SETTING_RANGES},
    }


@app.get("/api/players/{player_id}")
def player_detail(player_id: int) -> dict[str, Any]:
    players, meta = _players_and_meta()
    player = next((p for p in players if int(p["player_id"]) == player_id), None)
    if player is None:
        raise HTTPException(404, "Игрок не найден в активной загрузке")
    history = []
    for snap in db.list_snapshots():
        rows = db.load_players(snap["id"])
        row = next((r for r in rows if int(r["player_id"]) == player_id), None)
        if not row:
            continue
        enriched, _ = compute_metrics(rows, _settings())
        item = next((e for e in enriched if int(e["player_id"]) == player_id), None)
        history.append({
            "snapshot_id": snap["id"],
            "label": (snap["extracted_at"] or snap["uploaded_at"])[:10],
            "filename": snap["filename"],
            "cost": row.get("now_cost"),
            "form": row.get("form"),
            "total_points": row.get("total_points"),
            "selected_by_percent": row.get("selected_by_percent"),
            "ep_next": round(float(item["ep_next"]), 2) if item else None,
            "minutes": row.get("minutes"),
            "news": row.get("news") or "",
        })
    history.reverse()
    return {"player": player, "history": history, "model_meta": meta}


# ------------------------------------------------------------------- settings
@app.put("/api/settings")
async def update_settings(request: Request) -> dict[str, Any]:
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Ожидается JSON-объект")
    clean = _sanitise_settings(body)
    settings = db.save_settings(clean)
    if "bank" in clean:
        squad = db.get_squad()
        squad["bank"] = clean["bank"]
        db.save_squad(squad)
    return {"settings": settings}


@app.post("/api/settings/reset")
def reset_settings() -> dict[str, Any]:
    from .config import DEFAULT_SETTINGS
    return {"settings": db.save_settings(dict(DEFAULT_SETTINGS))}


# -------------------------------------------------------------- betting odds
@app.get("/api/odds")
def get_odds() -> dict[str, Any]:
    """Per-club coefficients and how their effect is distributed to players."""
    return odds_report(db.load_players(), _settings())


@app.post("/api/odds/bulk")
async def odds_bulk(request: Request) -> dict[str, Any]:
    """Paste a list of 'Club 1.85' lines; unknown clubs are reported back."""
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Ожидается JSON-объект")
    settings = _settings()
    clubs = sorted({p["club_name"] for p in db.load_players()})
    mode = body.get("mode") or settings.get("odds_mode", "win")
    if mode not in ("win", "direct"):
        mode = "win"
    old_mode = settings.get("odds_mode", "win")
    parsed, problems = parse_odds_text(body.get("text", ""), clubs, mode)
    current_odds = settings.get("odds", {}) or {}
    if mode != old_mode:
        current_odds = convert_values(
            current_odds, old_mode, mode,
            settings.get("odds_strength", 1.0), settings.get("odds_defence_weight", 0.7),
        )
    merged = parsed if body.get("replace") else {**current_odds, **parsed}
    patch = {"odds": merged, "odds_mode": mode}
    saved = db.save_settings(_sanitise_settings(patch))
    return {
        "odds": saved["odds"],
        "mode": saved["odds_mode"],
        "matched": list(parsed.keys()),
        "errors": problems,
        "set_count": len(saved["odds"]),
    }



# ---------------------------------------------------------------------- squad
@app.get("/api/squad")
def get_squad() -> dict[str, Any]:
    players, _ = _players_and_meta()
    squad = db.get_squad()
    return {
        "squad": squad,
        "validation": validate_squad(squad, players, _settings()),
        "players": [p for p in players if int(p["player_id"]) in {int(i) for i in squad.get("player_ids", [])}],
        "missing": _missing_squad_players(squad, players),
    }


@app.put("/api/squad")
async def update_squad(request: Request) -> dict[str, Any]:
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Ожидается JSON-объект")
    current = db.get_squad()
    ids = [int(i) for i in body.get("player_ids", current["player_ids"])]
    # De-duplicate while preserving order.
    ids = list(dict.fromkeys(ids))[:15]
    purchase = dict(current.get("purchase_prices", {}))
    for pid in ids:
        purchase.setdefault(str(pid), None)
    purchase = {k: v for k, v in purchase.items() if int(k) in ids}
    squad = db.save_squad({
        "player_ids": ids,
        "captain_id": body.get("captain_id", current.get("captain_id")),
        "vice_id": body.get("vice_id", current.get("vice_id")),
        "bank": float(body.get("bank", current.get("bank", 0.0))),
        "free_transfers": int(body.get("free_transfers", current.get("free_transfers", 1))),
        "purchase_prices": purchase,
        "is_demo": bool(body.get("is_demo", False)),
    })
    if "bank" in body:
        db.save_settings({"bank": float(body["bank"])})
    players, _ = _players_and_meta()
    return {
        "squad": squad,
        "validation": validate_squad(squad, players, _settings()),
    }


@app.post("/api/squad/apply")
async def apply_recommendation(request: Request) -> dict[str, Any]:
    body = await request.json()
    ids = [int(i) for i in body.get("player_ids", [])]
    if len(ids) != 15:
        raise HTTPException(400, "Нужно ровно 15 игроков")
    players, _ = _players_and_meta()
    by_id = {int(p["player_id"]): p for p in players}
    current = db.get_squad()
    old_purchase = current.get("purchase_prices", {})
    purchase = {
        str(pid): (old_purchase.get(str(pid)) or float(by_id[pid]["now_cost"]))
        for pid in ids if pid in by_id
    }
    squad = db.save_squad({
        "player_ids": ids,
        "captain_id": body.get("captain_id"),
        "vice_id": body.get("vice_id"),
        "bank": max(0.0, float(body.get("bank", 0.0))),
        "free_transfers": int(body.get("free_transfers", 1)),
        "purchase_prices": purchase,
        "is_demo": False,
    })
    db.save_settings({"bank": squad["bank"]})
    return {"squad": squad, "validation": validate_squad(squad, players, _settings())}


@app.post("/api/squad/demo")
def make_demo_squad() -> dict[str, Any]:
    players, _ = _players_and_meta()
    _, meta = _players_and_meta()
    result = build_demo_squad(players, _settings(), meta.get("games_played", 1))
    if result.get("status") != "optimal":
        raise HTTPException(400, "Не удалось собрать демонстрационный состав")
    ids = [p["player_id"] for p in result["players"]]
    squad = db.save_squad({
        "player_ids": ids,
        "captain_id": result["captain_id"],
        "vice_id": result["vice_id"],
        "bank": round(result["budget_left"], 1),
        "free_transfers": 1,
        "purchase_prices": {},
        "is_demo": True,
    })
    db.save_settings({"bank": squad["bank"]})
    return {"squad": squad}


# ------------------------------------------------------------------ optimiser
@app.post("/api/optimize")
async def run_optimize(request: Request) -> dict[str, Any]:
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Ожидается JSON-объект")
    players, meta = _players_and_meta()
    if not players:
        raise HTTPException(400, "Нет данных. Загрузите CSV со статистикой игроков.")
    settings = _settings()
    squad = db.get_squad()
    result = optimize(players, settings, squad, body, _missing_squad_players(squad, players))
    result["model_meta"] = meta
    result["squad_validation"] = validate_squad(squad, players, settings)
    return result


@app.post("/api/export")
async def export_recommendation(request: Request) -> Response:
    body = await request.json()
    players = body.get("players", [])
    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=";")
    writer.writerow(["Игрок", "Клуб", "Позиция", "Цена", "Роль", "Капитан", "Прогноз", "Форма"])
    for p in players:
        writer.writerow([
            p.get("name"), p.get("club"), p.get("position"), p.get("cost"),
            "основа" if p.get("role") == "starter" else "запас",
            ("К" if p.get("captain") else "ВК" if p.get("vice") else ""),
            p.get("ep"), p.get("form"),
        ])
    return Response(
        content="\ufeff" + buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="fpl_recommendation.csv"'},
    )


# ------------------------------------------------------------------ snapshots
@app.post("/api/upload")
async def upload_csv(file: UploadFile = File(...)) -> dict[str, Any]:
    raw = await file.read()
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(400, "Файл слишком большой (лимит 25 МБ)")
    try:
        parsed = ingest.parse_csv(raw, file.filename or "upload.csv")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    previous = db.load_players()
    previous_snapshot = _current_snapshot()
    sid = db.create_snapshot(
        filename=parsed["filename"], uploaded_at=parsed["uploaded_at"],
        extracted_at=parsed["extracted_at"], rows=parsed["rows"],
        columns=parsed["columns"], warnings=parsed["warnings"],
        checksum=parsed["checksum"],
    )
    db.set_active_snapshot_id(sid)
    diff = None
    if previous:
        diff = ingest.compare_snapshots(
            previous, parsed["rows"],
            previous_snapshot["filename"] if previous_snapshot else "прошлая загрузка",
            parsed["filename"],
        )
    players, model_meta = _players_and_meta()
    squad = db.get_squad()
    return {
        "snapshot_id": sid,
        "snapshot": next(s for s in db.list_snapshots() if s["id"] == sid),
        "diff": diff,
        "warnings": parsed["warnings"],
        "players": players,
        "model_meta": model_meta,
        "squad_validation": validate_squad(squad, players, _settings()),
        "clubs": sorted({p["club_name"] for p in players}),
        "missing_squad_players": _missing_squad_players(squad, players),
    }


@app.get("/api/snapshots")
def snapshots() -> dict[str, Any]:
    return {"snapshots": db.list_snapshots(), "active_id": db.get_active_snapshot_id()}


@app.post("/api/snapshots/{snapshot_id}/activate")
def activate_snapshot(snapshot_id: int) -> dict[str, Any]:
    known = {s["id"] for s in db.list_snapshots()}
    if snapshot_id not in known:
        raise HTTPException(404, "Загрузка не найдена")
    db.set_active_snapshot_id(snapshot_id)
    players, model_meta = _players_and_meta()
    squad = db.get_squad()
    return {
        "active_id": snapshot_id,
        "players": players,
        "model_meta": model_meta,
        "squad_validation": validate_squad(squad, players, _settings()),
        "clubs": sorted({p["club_name"] for p in players}),
        "missing_squad_players": _missing_squad_players(squad, players),
    }


@app.delete("/api/snapshots/{snapshot_id}")
def remove_snapshot(snapshot_id: int) -> dict[str, Any]:
    known = db.list_snapshots()
    if len(known) <= 1:
        raise HTTPException(400, "Нельзя удалить единственную загрузку")
    db.delete_snapshot(snapshot_id)
    if db.get_active_snapshot_id() == snapshot_id:
        remaining = db.list_snapshots()
        db.set_active_snapshot_id(remaining[0]["id"])
    return {"snapshots": db.list_snapshots(), "active_id": db.get_active_snapshot_id()}


@app.get("/api/diff")
def diff(from_id: int, to_id: int) -> dict[str, Any]:
    known = {s["id"]: s for s in db.list_snapshots()}
    if from_id not in known or to_id not in known:
        raise HTTPException(404, "Загрузка не найдена")
    older = db.load_players(from_id)
    newer = db.load_players(to_id)
    return ingest.compare_snapshots(older, newer, known[from_id]["filename"], known[to_id]["filename"])


# Static frontend must be mounted last so /api/* keeps priority.
app.mount("/", StaticFiles(directory=str(STATIC), html=True), name="static")
