import pandas as pd
import pytest

from app.ingest import compare_snapshots, parse_csv
from app.main import SEED_CSV


def test_parse_supplied_file():
    parsed = parse_csv(SEED_CSV.read_bytes(), "week1.csv")
    assert len(parsed["rows"]) == 668
    assert parsed["extracted_at"].startswith("2026-10-22")
    assert {r["position_name"] for r in parsed["rows"]} == {"GKP", "DEF", "MID", "FWD"}
    assert 3.9 <= min(r["now_cost"] for r in parsed["rows"]) <= 4.5
    assert max(r["now_cost"] for r in parsed["rows"]) == 15.7
    assert all(isinstance(r["news"], str) for r in parsed["rows"])


def test_raw_fpl_api_prices_are_scaled():
    rows = pd.read_csv(SEED_CSV).head(30).copy()
    rows["now_cost"] = (rows["now_cost"] * 10).round().astype(int)
    parsed = parse_csv(rows.to_csv(index=False).encode(), "raw.csv")
    assert any("Цены переведены" in w for w in parsed["warnings"])
    assert 3.9 <= min(r["now_cost"] for r in parsed["rows"]) <= 5.0


def test_alternative_column_names_and_numeric_positions():
    rows = pd.read_csv(SEED_CSV).head(30).copy()
    rows = rows.rename(columns={
        "player_id": "id", "player_name": "web_name", "club_name": "team",
        "position_name": "element_type", "now_cost": "value",
    })
    rows["element_type"] = rows["element_type"].map({"GKP": 1, "DEF": 2, "MID": 3, "FWD": 4})
    parsed = parse_csv(rows.to_csv(index=False).encode(), "aliases.csv")
    assert len(parsed["rows"]) == 30
    assert {r["position_name"] for r in parsed["rows"]} == {"GKP", "DEF", "MID", "FWD"}
    assert any("альтернативным именам" in w for w in parsed["warnings"])


def test_missing_required_columns_raise():
    with pytest.raises(ValueError) as exc:
        parse_csv(b"a,b,c\n1,2,3\n", "bad.csv")
    assert "player_id" in str(exc.value)


def test_duplicates_and_invalid_rows_are_reported():
    rows = pd.read_csv(SEED_CSV).head(30)
    duplicate = rows.iloc[[0]].copy()
    no_id = rows.iloc[[1]].copy()
    no_id["player_id"] = None
    bad = pd.concat([rows, duplicate, no_id], ignore_index=True)
    parsed = parse_csv(bad.to_csv(index=False).encode(), "dirty.csv")
    assert len(parsed["rows"]) == 30
    assert any("дубликатов" in w for w in parsed["warnings"])
    assert any("player_id" in w for w in parsed["warnings"])


def test_semicolon_delimiter_and_cp1252():
    rows = pd.read_csv(SEED_CSV).head(20)
    raw = rows.to_csv(index=False, sep=";").encode("cp1252", errors="replace")
    parsed = parse_csv(raw, "semicolon.csv")
    assert len(parsed["rows"]) == 20
    assert parsed["rows"][0]["player_name"]


def test_compare_snapshots():
    old = parse_csv(SEED_CSV.read_bytes(), "old.csv")["rows"]
    new = [dict(r) for r in old]
    new[0]["now_cost"] = float(new[0]["now_cost"]) + 0.2
    new[1]["form"] = float(new[1]["form"]) + 3
    new[2]["news"] = "Knock - 50% chance of playing"
    diff = compare_snapshots(old, new[:-1], "old", "new")
    assert diff["price_up"][0]["price"] == 0.2
    assert diff["form_up"][0]["form"] == 3
    assert len(diff["departures"]) == 1
    assert diff["news_changes"]
