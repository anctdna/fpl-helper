#!/usr/bin/env node
/* Сравнение браузерного порта с Python-эталоном.
 *
 * Запуск из корня репозитория:  node tools/parity.mjs
 * Нужен Python 3.10+ и установленные requirements.txt (pandas/scipy) — это
 * эталонная реализация, а не часть приложения.
 *
 * Сравниваются: разбор CSV, модель ожидаемых очков, MILP-оптимизатор (три
 * режима) и планировщик чипов. Код возврата 1, если есть расхождения. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSV = path.join(ROOT, 'data', 'fpl_player_statistics.csv');
const OUT = path.join(os.tmpdir(), `fpl-parity-${process.pid}.json`);

const PYTHON = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(ROOT)})
from app import chips, ingest, optimizer
from app.config import DEFAULT_SETTINGS
from app.model import compute_metrics

csv_path = Path(${JSON.stringify(CSV)})
parsed = ingest.parse_csv(csv_path.read_bytes(), csv_path.name)
settings = dict(DEFAULT_SETTINGS)
players, meta = compute_metrics(parsed['rows'], settings)

demo = optimizer.build_demo_squad(players, settings, meta['games_played'])
squad = {
    'player_ids': [p['player_id'] for p in demo['players']],
    'captain_id': demo['captain_id'],
    'vice_id': demo['vice_id'],
    'bank': 0.5,
    'free_transfers': 2,
    'purchase_prices': {},
    'is_demo': True,
}
runs = {}
for mode, horizon in (('transfers', 'balanced'), ('lineup', 'next'), ('wildcard', 'season')):
    runs[mode] = optimizer.optimize(players, settings, squad, {'mode': mode, 'horizon': horizon})

validation = optimizer.validate_squad(squad, players, settings)
report = chips.evaluate(players, settings, squad, [], validation, [], meta)

Path(${JSON.stringify(OUT)}).write_text(json.dumps({
    'ingest': {
        'rows': len(parsed['rows']),
        'columns': parsed['columns'],
        'warnings': parsed['warnings'],
        'checksum': parsed['checksum'],
        'extracted_at': parsed['extracted_at'],
        'first': {k: parsed['rows'][0].get(k) for k in sorted(parsed['rows'][0])},
    },
    'players': players,
    'meta': meta,
    'settings': settings,
    'squad': squad,
    'optimize': runs,
    'validation': validation,
    'chips': report,
}, ensure_ascii=False))
`;

function runPython() {
  execFileSync('python3', ['-c', PYTHON], { stdio: ['ignore', 'inherit', 'inherit'], cwd: ROOT });
  const payload = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  fs.unlinkSync(OUT);
  return payload;
}

const { parseCsv } = await import(path.join(ROOT, 'static/js/core/ingest.js'));
const { computeMetrics } = await import(path.join(ROOT, 'static/js/core/model.js'));
const { optimize, validateSquad, loadSolver } = await import(path.join(ROOT, 'static/js/core/optimizer.js'));
const { evaluate } = await import(path.join(ROOT, 'static/js/core/chips.js'));

const golden = runPython();
const failures = [];
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};

/* ------------------------------------------------------------------- ingest */
const raw = new Uint8Array(fs.readFileSync(CSV));
const parsed = parseCsv(raw, 'fpl_player_statistics.csv');
check('CSV: количество строк', parsed.rows.length === golden.ingest.rows,
  `${parsed.rows.length} / ${golden.ingest.rows}`);
check('CSV: колонки', JSON.stringify(parsed.columns) === JSON.stringify(golden.ingest.columns));
check('CSV: предупреждения', JSON.stringify(parsed.warnings) === JSON.stringify(golden.ingest.warnings));
check('CSV: extracted_at', parsed.extracted_at === golden.ingest.extracted_at);
let cellDiffs = 0;
const firstPy = golden.ingest.first;
for (const [key, value] of Object.entries(firstPy)) {
  const mine = parsed.rows[0][key] ?? null;
  const same = typeof value === 'number' && typeof mine === 'number'
    ? Math.abs(value - mine) < 1e-9
    : mine === value;
  if (!same) cellDiffs += 1;
}
check('CSV: значения первой строки', cellDiffs === 0, `${cellDiffs} расхождений`);

/* -------------------------------------------------------------------- model */
const [players, meta] = computeMetrics(parsed.rows, golden.settings);
check('модель: количество игроков', players.length === golden.players.length,
  `${players.length} / ${golden.players.length}`);
check('модель: сыграно туров', meta.games_played === golden.meta.games_played,
  `${meta.games_played} / ${golden.meta.games_played}`);
const goldenById = new Map(golden.players.map((p) => [p.player_id, p]));
const fields = ['ep_next', 'ep_season', 'ep_balanced', 'ep_model', 'xg90', 'xa90', 'xgc90',
  'availability', 'odds_points', 'form', 'now_cost', 'value_next', 'dc90', 'bonus90'];
let worst = 0;
let worstField = '';
for (const player of players) {
  const reference = goldenById.get(player.player_id);
  if (!reference) continue;
  for (const field of fields) {
    const diff = Math.abs((player[field] ?? 0) - (reference[field] ?? 0));
    if (diff > worst) { worst = diff; worstField = `${player.player_name}.${field}`; }
  }
}
check('модель: максимальное расхождение ≤ 0.0005', worst <= 0.0005,
  `${worst.toFixed(6)} (${worstField || '—'})`);

/* ---------------------------------------------------------------- optimizer */
const highs = await loadSolver();
for (const [mode, reference] of Object.entries(golden.optimize)) {
  const result = await optimize(players, golden.settings, golden.squad, { mode, horizon: reference.horizon }, [], highs);
  const same = result.status === reference.status
    && Math.abs(result.projected_points - reference.projected_points) < 0.05
    && result.num_transfers === reference.num_transfers
    && result.formation === reference.formation
    && Math.abs((result.gain ?? 0) - (reference.gain ?? 0)) < 0.05;
  check(`оптимизатор: ${mode}`, same,
    `${result.projected_points} / ${reference.projected_points}, `
    + `${result.formation} / ${reference.formation}, `
    + `${result.num_transfers} / ${reference.num_transfers} трансферов`);
}

/* -------------------------------------------------------------------- chips */
const validation = validateSquad(golden.squad, players, golden.settings);
check('валидатор состава', JSON.stringify(validation) === JSON.stringify(golden.validation));
const report = await evaluate(players, golden.settings, golden.squad, [], validation, [], meta, highs);
const chipsEqual = JSON.stringify(report.chips) === JSON.stringify(golden.chips.chips);
check('чипы: карточки', chipsEqual);
check('чипы: половины сезона', JSON.stringify(report.halves) === JSON.stringify(golden.chips.halves));
check('чипы: план', JSON.stringify(report.plan) === JSON.stringify(golden.chips.plan));

console.log('');
if (failures.length) {
  console.error(`Расхождения: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('Порт совпадает с Python-эталоном.');
