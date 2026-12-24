/* CSV ingestion, schema validation and snapshot comparison — twin of app/ingest.py. */

import { NUMERIC_COLUMNS, REQUIRED_COLUMNS } from './config.js';

const POSITION_ALIASES = {
  GKP: 'GKP', GK: 'GKP', GOALKEEPER: 'GKP', 'ВР': 'GKP', 1: 'GKP',
  DEF: 'DEF', DEFENDER: 'DEF', 'ЗЩ': 'DEF', 2: 'DEF',
  MID: 'MID', MIDFIELDER: 'MID', 'ПЗ': 'MID', 3: 'MID',
  FWD: 'FWD', FORWARD: 'FWD', 'НП': 'FWD', STR: 'FWD', 4: 'FWD',
};

const COLUMN_ALIASES = {
  web_name: 'player_name', name: 'player_name', full_name: 'player_name',
  team: 'club_name', club: 'club_name', team_name: 'club_name',
  position: 'position_name', element_type: 'position_name', role: 'position_name',
  value: 'now_cost', cost: 'now_cost', price: 'now_cost',
  id: 'player_id', element: 'player_id',
};

const USEFUL_COLUMNS = [
  'minutes', 'starts', 'form', 'total_points', 'bonus', 'expected_goals',
  'expected_assists', 'expected_goals_conceded', 'saves', 'clean_sheets',
  'goals_conceded', 'selected_by_percent', 'transfers_in_event', 'news',
  'expected_goals_per_90', 'expected_assists_per_90',
  'expected_goals_conceded_per_90', 'defensive_contribution_per_90',
];

const DELIMITERS = [',', ';', '\t', '|', ':'];

/** Split CSV text into rows of cells (RFC 4180: quotes, escaped quotes, newlines). */
export function parseCsvText(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else { quoted = false; }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field.replace(/\r$/, ''));
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || (r[0] ?? '').trim() !== '');
}

/** Guess the separator the way pandas' `sep=None` sniffing does, but simply. */
export function sniffDelimiter(text) {
  const header = text.replace(/^\uFEFF/, '').split('\n')[0] || '';
  let best = ',';
  let bestCount = -1;
  for (const delimiter of DELIMITERS) {
    const count = parseCsvText(header, delimiter)[0]?.length ?? 0;
    if (count > bestCount) { best = delimiter; bestCount = count; }
  }
  return best;
}

function decodeBytes(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  for (const encoding of ['utf-8', 'windows-1252', 'iso-8859-1']) {
    try {
      const text = new TextDecoder(encoding, { fatal: encoding === 'utf-8' }).decode(bytes);
      return text;
    } catch (err) {
      if (encoding === 'iso-8859-1') throw err;
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** pandas `to_numeric(errors="coerce")` for a single cell. */
export function toNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text || /^(nan|na|n\/a|null|none|-|—)$/i.test(text)) return null;
  const normalised = text.replace(/\s/g, '');
  if (!/^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(normalised)) return null;
  const value2 = Number(normalised);
  return Number.isFinite(value2) ? value2 : null;
}

const text = (value) => (value === null || value === undefined ? '' : String(value).trim());

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

export async function sha256Short(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
  }
  // Deterministic fallback for environments without SubtleCrypto.
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0').repeat(2).slice(0, 16);
}

export function parseCsv(raw, filename = 'upload.csv') {
  const decoded = decodeBytes(raw);
  const delimiter = sniffDelimiter(decoded);
  const grid = parseCsvText(decoded, delimiter);
  if (!grid.length) throw new Error('Файл пустой или не похож на CSV.');
  const header = grid[0].map((c) => text(c).toLowerCase());
  const warnings = [];

  let columns = header.slice();
  const rename = {};
  for (const [alias, target] of Object.entries(COLUMN_ALIASES)) {
    if (!columns.includes(target) && columns.includes(alias)) {
      rename[alias] = target;
      columns = columns.map((c) => (c === alias ? target : c));
      warnings.push(`${alias} → ${target}`);
    }
  }
  if (warnings.length) {
    warnings.unshift(`Колонки распознаны по альтернативным именам: ${warnings.join(', ')}`);
    warnings.length = 1;
  }

  const missingRequired = REQUIRED_COLUMNS.filter((c) => !columns.includes(c));
  if (missingRequired.length) {
    throw new Error(`В файле отсутствуют обязательные колонки: ${missingRequired.join(', ')}`);
  }
  const missingUseful = USEFUL_COLUMNS.filter((c) => !columns.includes(c));
  if (missingUseful.length) {
    warnings.push('Нет дополнительных колонок (прогноз будет точнее с ними): '
      + missingUseful.slice(0, 12).join(', ') + (missingUseful.length > 12 ? '…' : ''));
  }

  const rows = [];
  for (let r = 1; r < grid.length; r += 1) {
    const cells = grid[r];
    const record = {};
    let empty = true;
    for (let c = 0; c < columns.length; c += 1) {
      const key = columns[c];
      const cell = cells[c];
      // pandas turns empty CSV fields into NA, so keep nulls rather than ''.
      record[key] = text(cell) === '' ? null : cell;
      if (text(cell) !== '') empty = false;
    }
    if (!empty) rows.push(record);
  }
  if (!rows.length) throw new Error('В файле нет строк с данными.');

  for (const col of NUMERIC_COLUMNS) {
    for (const row of rows) if (col in row) row[col] = toNumber(row[col]);
  }
  for (const row of rows) row.news = text(row.news);

  let badIds = 0;
  for (const row of rows) {
    row.player_id = toNumber(row.player_id);
    if (row.player_id === null) badIds += 1;
  }
  if (badIds) warnings.push(`Пропущено строк без player_id: ${badIds}`);
  let kept = rows.filter((row) => row.player_id !== null);
  for (const row of kept) row.player_id = Math.trunc(row.player_id);

  const seen = new Map();
  for (const row of kept) seen.set(row.player_id, row);
  const duplicates = kept.length - seen.size;
  if (duplicates) warnings.push(`Найдено дубликатов player_id (оставлена последняя запись): ${duplicates}`);
  kept = [...seen.values()];

  let unknownPos = 0;
  const positioned = [];
  for (const row of kept) {
    const code = text(row.position_name).toUpperCase();
    const pos = POSITION_ALIASES[code];
    if (!pos) { unknownPos += 1; continue; }
    row.position_name = pos;
    positioned.push(row);
  }
  if (unknownPos) warnings.push(`Строк с неизвестной позицией (пропущены): ${unknownPos}`);
  kept = positioned;

  const costs = kept.map((row) => toNumber(row.now_cost)).filter((v) => v !== null).sort((a, b) => a - b);
  const medianCost = costs.length
    ? (costs.length % 2 ? costs[(costs.length - 1) / 2] : (costs[costs.length / 2 - 1] + costs[costs.length / 2]) / 2)
    : 0;
  let costScaled = false;
  if (medianCost > 20) {
    for (const row of kept) {
      const value = toNumber(row.now_cost);
      row.now_cost = value === null ? null : value / 10.0;
    }
    costScaled = true;
    warnings.push('Цены переведены из десятых долей миллиона в миллионы (например, 53 → 5.3).');
  }
  for (const row of kept) {
    const value = toNumber(row.now_cost);
    row.now_cost = Math.min(20, Math.max(3, value === null ? 4.0 : value));
  }

  for (const row of kept) {
    for (const col of ['player_name', 'club_name', 'first_name', 'second_name']) {
      if (col in row) row[col] = text(row[col]);
    }
    row.player_name = text(row.player_name)
      || `${text(row.first_name)} ${text(row.second_name)}`.trim()
      || `Player ${row.player_id}`;
    row.club_name = text(row.club_name) || 'Unknown';
  }

  let extractedAt = null;
  if (columns.includes('extracted_at')) {
    for (const row of kept) {
      const value = text(row.extracted_at);
      if (value) { extractedAt = value; break; }
    }
  }

  if (kept.length < 15) {
    throw new Error('В файле слишком мало игроков для построения команды (меньше 15).');
  }
  warnings.push(`Загружено игроков: ${kept.length}.`);

  return {
    rows: kept,
    columns,
    warnings,
    extracted_at: extractedAt,
    uploaded_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    filename,
    checksum: null, // filled in by the caller with sha256Short()
    cost_scaled: costScaled,
  };
}

const numOr0 = (value) => {
  const parsed = toNumber(value);
  return parsed === null ? 0 : parsed;
};

/** Weekly change report: prices, form, points, news, arrivals/departures. */
export function compareSnapshots(oldRows, newRows, oldLabel = 'прошлая загрузка', newLabel = 'новая загрузка') {
  const old = new Map(oldRows.map((r) => [Math.trunc(numOr0(r.player_id)), r]));
  const next = new Map(newRows.map((r) => [Math.trunc(numOr0(r.player_id)), r]));
  const fields = [
    ['now_cost', 'price'],
    ['total_points', 'points'],
    ['form', 'form'],
    ['selected_by_percent', 'ownership'],
    ['minutes', 'minutes'],
    ['transfers_in_event', 'transfers_in'],
  ];
  const changes = [];
  const newsChanges = [];

  for (const [pid, cur] of next.entries()) {
    const prev = old.get(pid);
    if (!prev) continue;
    const item = {
      player_id: pid,
      name: cur.player_name ?? null,
      club: cur.club_name ?? null,
      position: cur.position_name ?? null,
      now_cost: numOr0(cur.now_cost),
    };
    for (const [col, key] of fields) {
      item[key] = round3(numOr0(cur[col]) - numOr0(prev[col]));
    }
    changes.push(item);
    if (text(cur.news) !== text(prev.news)) {
      newsChanges.push({
        player_id: pid,
        name: cur.player_name ?? null,
        club: cur.club_name ?? null,
        old_news: text(prev.news) || '—',
        new_news: text(cur.news) || '—',
      });
    }
  }

  const card = (pid, r) => ({
    player_id: pid,
    name: r.player_name ?? null,
    club: r.club_name ?? null,
    position: r.position_name ?? null,
    now_cost: numOr0(r.now_cost),
  });
  const arrivals = [...next.entries()].filter(([pid]) => !old.has(pid)).map(([pid, r]) => card(pid, r));
  const departures = [...old.entries()].filter(([pid]) => !next.has(pid)).map(([pid, r]) => card(pid, r));

  const top = (key, reverse) => changes
    .filter((c) => Math.abs(c[key]) > 1e-9)
    .sort((a, b) => (reverse ? b[key] - a[key] : a[key] - b[key]))
    .slice(0, 10);

  return {
    old_label: oldLabel,
    new_label: newLabel,
    common: changes.length,
    arrivals,
    departures,
    price_up: top('price', true),
    price_down: top('price', false),
    form_up: top('form', true),
    points_up: top('points', true),
    net_transfers: top('transfers_in', true),
    news_changes: newsChanges,
    price_changes: changes.filter((c) => Math.abs(c.price) > 1e-9).length,
    players_gained_points: changes.filter((c) => c.points > 0).length,
    total_points_delta: round3(changes.reduce((acc, c) => acc + c.points, 0)),
  };
}
