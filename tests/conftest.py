import pytest
from fastapi.testclient import TestClient

from app import db
from app.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A completely fresh, isolated database seeded from the bundled CSV."""
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def seed_rows():
    from app.ingest import parse_csv
    from app.main import SEED_CSV
    return parse_csv(SEED_CSV.read_bytes(), SEED_CSV.name)
