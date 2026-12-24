/* FPL Helper — «сервер» внутри браузера.
 *
 * Раньше этот модуль ходил в FastAPI по fetch. Теперь те же самые эндпоинты
 * выполняются локально: модель, MILP-оптимизатор (HiGHS в WebAssembly), чипы и
 * профили считаются в телефоне, данные лежат в IndexedDB. UI.js и app.js
 * работают с этим объектом точно так же, как раньше с сетью. */

import {
  CHIPS, CHIP_CRITERIA, DEFAULT_SETTINGS, HORIZONS, MAX_PER_CLUB,
  POSITION_LABELS, POSITION_ORDER, SEASON_HALVES, SETTING_RANGES, SQUAD_QUOTA,
} from './core/config.js';
import { compareSnapshots, parseCsv, sha256Short } from './core/ingest.js';
import { computeMetrics, oddsReport } from './core/model.js';
import {
  buildDemoSquad, loadSolver, optimize as solveOptimize, validateSquad,
} from './core/optimizer.js';
import { currentGameweek, evaluate as evaluateChips, summaryOnly } from './core/chips.js';
import { cleanOdds, convertValues, parseOddsText } from './core/odds.js';
import * as store from './core/store.js';

const BUNDLED_CSV = new URL('../data/fpl_player_statistics.csv', import.meta.url);

const clone = (value) => JSON.parse(JSON.stringify(value));

async function readUpload(file) {
  if (file.size > 25 * 1024 * 1024) throw new Error('Файл слишком большой (лимит 25 МБ)');
  const buffer = new Uint8Array(await file.arrayBuffer());
  const parsed = parseCsv(buffer, file.name || 'upload.csv');
  parsed.checksum = await sha256Short(buffer);
  return parsed;
}

async function parseBundled(buffer, filename) {
  const parsed = parseCsv(buffer, filename);
  parsed.checksum = await sha256Short(buffer);
  return parsed;
}

/* ------------------------------------------------------------------- helpers */

const metricCache = new Map();

async function settingsSignature(settings) {
  return JSON.stringify(settings);
}

async function playersAndMeta(snapshotId = null) {
  const settings = await store.getSettings();
  const sid = snapshotId ?? await store.getActiveSnapshotId();
  const cacheKey = `${sid}|${await settingsSignature(settings)}`;
  if (metricCache.has(cacheKey)) return metricCache.get(cacheKey);
  const rows = await store.loadPlayers(sid);
  const result = computeMetrics(rows, settings);
  if (metricCache.size > 4) metricCache.clear();
  metricCache.set(cacheKey, result);
  return result;
}

async function currentSnapshot() {
  const snapshots = await store.listSnapshots();
  const active = await store.getActiveSnapshotId();
  return snapshots.find((s) => s.id === active) || snapshots[0] || null;
}

async function missingSquadPlayers(squad, players) {
  const known = new Set(players.map((p) => Number(p.player_id)));
  const missing = [];
  for (const raw of squad.player_ids || []) {
    const pid = Number(raw);
    if (known.has(pid)) continue;
    const old = await store.loadPlayersFromAnySnapshot(pid);
    missing.push({
      player_id: pid,
      name: old?.player_name || `Игрок ${pid}`,
      club: old?.club_name || '—',
      position: old?.position_name || '—',
      cost: Number(old?.now_cost || 4.0) || 4.0,
    });
  }
  return missing;
}

const sortedUnique = (values) => [...new Set(values)].sort();

async function sanitiseSettings(patch) {
  const current = await store.getSettings();
  const allowed = new Set([...Object.keys(current), 'fdr', 'locked', 'banned', 'odds', 'odds_mode']);
  const rawKeys = new Set(['fdr', 'locked', 'banned', 'horizon', 'odds', 'odds_mode']);
  const clean = {};
  for (let [key, value] of Object.entries(patch)) {
    if (!allowed.has(key) || key === 'active_snapshot_id') continue;
    if (rawKeys.has(key)) {
      clean[key] = value;
      continue;
    }
    if (key in SETTING_RANGES) {
      const [low, high] = SETTING_RANGES[key];
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) continue;
      value = Math.max(low, Math.min(high, parsed));
      if (['free_transfers', 'max_transfers', 'max_per_club'].includes(key)) value = Math.trunc(value);
    }
    clean[key] = value;
  }

  const rows = await store.loadPlayers();
  const clubs = sortedUnique(rows.map((r) => r.club_name));
  const oldMode = current.odds_mode || 'win';
  let newMode = clean.odds_mode ?? oldMode;
  if (!['win', 'direct'].includes(newMode)) newMode = oldMode;
  clean.odds_mode = newMode;
  if ('odds' in clean || newMode !== oldMode) {
    let rawOdds = 'odds' in clean ? clean.odds : (current.odds || {});
    if (!('odds' in clean) && newMode !== oldMode) {
      rawOdds = convertValues(
        rawOdds, oldMode, newMode,
        Number(current.odds_strength ?? 1.0), Number(current.odds_defence_weight ?? 0.7),
      );
    }
    clean.odds = cleanOdds(rawOdds && typeof rawOdds === 'object' && !Array.isArray(rawOdds) ? rawOdds : {}, clubs, newMode);
  }
  return clean;
}

let chipCache = { key: null, report: null };

async function chipReport(force = false) {
  const [players, meta] = await playersAndMeta();
  const settings = await store.getSettings();
  const squad = await store.getSquad();
  const records = await store.listChips();
  const key = JSON.stringify({ snapshot: await store.getActiveSnapshotId(), settings, squad, records, n: players.length });
  if (!force && chipCache.key === key && chipCache.report) return chipCache.report;
  const validation = validateSquad(squad, players, settings);
  const highs = await loadSolver();
  const report = await evaluateChips(
    players, settings, squad, await missingSquadPlayers(squad, players),
    validation, records, meta, highs,
  );
  report.validation = validation;
  report.chips_meta = { definitions: CHIPS, halves: SEASON_HALVES, criteria: CHIP_CRITERIA };
  chipCache = { key, report };
  return report;
}

function playerPayload(players, squad) {
  const ids = new Set((squad.player_ids || []).map(Number));
  return players.filter((p) => ids.has(Number(p.player_id)));
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/* ---------------------------------------------------------------------- api */

const impl = {
  /** Первый запуск: профиль по умолчанию + встроенный CSV в IndexedDB. */
  async init() {
    const seeded = await store.ensureSeed(BUNDLED_CSV.href, parseBundled);
    if (seeded.seeded) chipCache = { key: null, report: null };
    return seeded;
  },

  async bootstrap() {
    const [players, modelMeta] = await playersAndMeta();
    const squad = await store.getSquad();
    const settings = await store.getSettings();
    const snapshots = await store.listSnapshots();
    const validation = validateSquad(squad, players, settings);

    let diff = null;
    if (snapshots.length >= 2) {
      const newer = await store.loadPlayers(snapshots[0].id);
      const older = await store.loadPlayers(snapshots[1].id);
      diff = compareSnapshots(older, newer, snapshots[1].filename, snapshots[0].filename);
    }
    const active = await store.getActiveSnapshotId();
    const snapshot = snapshots.find((s) => s.id === active) || snapshots[0] || null;

    return {
      snapshot,
      snapshots,
      settings,
      squad,
      squad_validation: validation,
      players,
      model_meta: modelMeta,
      diff,
      missing_squad_players: await missingSquadPlayers(squad, players),
      clubs: sortedUnique(players.map((p) => p.club_name)),
      positions: POSITION_ORDER.map((code) => ({
        code, label: POSITION_LABELS[code], quota: SQUAD_QUOTA[code],
      })),
      horizons: Object.entries(HORIZONS).map(([code, value]) => ({ code, ...value })),
      odds_info: {
        mode: modelMeta.odds_mode || 'win',
        set_count: modelMeta.odds_set_count || 0,
        clubs_total: modelMeta.odds_clubs_total || 0,
        clubs: modelMeta.odds_clubs || [],
        future_weight: modelMeta.odds_future_weight ?? 0.2,
      },
      chips_info: summaryOnly(await store.listChips(), settings, modelMeta),
      profiles: await store.listProfiles(),
      active_profile: await store.getActiveProfile(),
      defaults: { setting_ranges: SETTING_RANGES },
    };
  },

  async optimize(params) {
    const [players, meta] = await playersAndMeta();
    if (!players.length) throw new Error('Нет данных. Загрузите CSV со статистикой игроков.');
    const settings = await store.getSettings();
    const squad = await store.getSquad();
    const highs = await loadSolver();
    const result = await solveOptimize(
      players, settings, squad, params || {},
      await missingSquadPlayers(squad, players), highs,
    );
    if (result.status !== 'optimal') {
      throw new Error(result.message || 'Не удалось собрать состав');
    }
    result.model_meta = meta;
    result.squad_validation = validateSquad(squad, players, settings);
    return result;
  },

  async saveSettings(patch) {
    const clean = await sanitiseSettings(patch || {});
    const settings = await store.saveSettings(clean);
    if ('bank' in clean) {
      const squad = await store.getSquad();
      squad.bank = clean.bank;
      await store.saveSquad(squad);
    }
    chipCache = { key: null, report: null };
    return { settings };
  },

  async resetSettings() {
    const settings = await store.saveSettings(clone(DEFAULT_SETTINGS));
    chipCache = { key: null, report: null };
    return { settings };
  },

  async profiles() {
    return { profiles: await store.listProfiles(), active: await store.getActiveProfile() };
  },

  async createProfile(payload) {
    const body = payload || {};
    const name = String(body.name || '').trim();
    if (!name) throw new Error('Укажите название профиля');
    let source = null;
    if (body.copy_from !== null && body.copy_from !== undefined && body.copy_from !== '' && body.copy_from !== false) {
      source = Number(body.copy_from);
      if (!Number.isFinite(source)) throw new Error('Некорректный профиль-источник');
      const known = new Set((await store.listProfiles()).map((p) => p.id));
      if (!known.has(source)) throw new Error('Профиль-источник не найден');
    }
    const created = await store.createProfile(name, source);
    if (body.activate) {
      await store.activateProfile(created.id);
      chipCache = { key: null, report: null };
    }
    return {
      profiles: await store.listProfiles(),
      active: await store.getActiveProfile(),
      created,
    };
  },

  async renameProfile(id, name) {
    await store.renameProfile(Number(id), name);
    return { profiles: await store.listProfiles(), active: await store.getActiveProfile() };
  },

  async activateProfile(id) {
    const profile = await store.activateProfile(Number(id));
    chipCache = { key: null, report: null };
    return { profiles: await store.listProfiles(), active: profile };
  },

  async deleteProfile(id) {
    await store.deleteProfile(Number(id));
    chipCache = { key: null, report: null };
    return { profiles: await store.listProfiles(), active: await store.getActiveProfile() };
  },

  async exportProfile(id) {
    const pid = id ?? (await store.getActiveProfile()).id;
    return store.exportProfile(Number(pid));
  },

  async backup() {
    return store.exportAllProfiles();
  },

  async importProfile(body) {
    const payload = body && typeof body.payload === 'object' && body.payload !== null ? body.payload : body;
    let target = null;
    if (body && body.replace_profile_id !== null && body.replace_profile_id !== undefined
        && body.replace_profile_id !== '' && Number(body.replace_profile_id) !== 0) {
      target = Number(body.replace_profile_id);
      const known = new Set((await store.listProfiles()).map((p) => p.id));
      if (!known.has(target)) throw new Error('Профиль для замены не найден');
    }
    const imported = await store.importProfile(payload, (body && body.name) || null, target);
    if (body && body.activate) {
      await store.activateProfile(imported.id);
      chipCache = { key: null, report: null };
    }
    return {
      profiles: await store.listProfiles(),
      active: await store.getActiveProfile(),
      imported,
    };
  },

  async chips(force = false) {
    return chipReport(force);
  },

  async setChip(code, payload) {
    if (!CHIPS.some((c) => c.code === code)) throw new Error('Неизвестный чип');
    const body = payload || {};
    const period = Math.trunc(Number(body.period || 0));
    if (![1, 2].includes(period)) throw new Error('Половина сезона должна быть 1 или 2');
    const status = String(body.status || 'available');
    if (!store.CHIP_STATUSES.includes(status)) throw new Error('Статус должен быть available, planned или used');
    let gameweek = null;
    if (status !== 'available' && body.gameweek !== null && body.gameweek !== undefined && body.gameweek !== '') {
      const parsed = Math.trunc(Number(body.gameweek));
      if (!Number.isFinite(parsed)) throw new Error('Некорректный тур');
      gameweek = Math.max(1, Math.min(38, parsed));
    } else if (status !== 'available') {
      const [, meta] = await playersAndMeta();
      gameweek = currentGameweek(await store.getSettings(), meta);
    }
    await store.saveChip(code, period, status, gameweek, body.note ?? null);
    return chipReport(true);
  },

  async resetChips() {
    await store.resetChips();
    return chipReport(true);
  },

  async getOdds() {
    const rows = await store.loadPlayers();
    return oddsReport(rows, await store.getSettings());
  },

  async oddsBulk(text, mode, replace) {
    const settings = await store.getSettings();
    const rows = await store.loadPlayers();
    const clubs = sortedUnique(rows.map((r) => r.club_name));
    let chosen = mode || settings.odds_mode || 'win';
    if (!['win', 'direct'].includes(chosen)) chosen = 'win';
    const oldMode = settings.odds_mode || 'win';
    const [parsed, problems] = parseOddsText(text || '', clubs, chosen);
    let currentOdds = settings.odds || {};
    if (chosen !== oldMode) {
      currentOdds = convertValues(
        currentOdds, oldMode, chosen,
        Number(settings.odds_strength ?? 1.0), Number(settings.odds_defence_weight ?? 0.7),
      );
    }
    const merged = replace ? parsed : { ...currentOdds, ...parsed };
    const clean = await sanitiseSettings({ odds: merged, odds_mode: chosen });
    const saved = await store.saveSettings(clean);
    chipCache = { key: null, report: null };
    return {
      odds: saved.odds,
      mode: saved.odds_mode,
      matched: Object.keys(parsed),
      errors: problems,
      set_count: Object.keys(saved.odds || {}).length,
    };
  },

  async getSquad() {
    const [players] = await playersAndMeta();
    const squad = await store.getSquad();
    return {
      squad,
      validation: validateSquad(squad, players, await store.getSettings()),
      players: playerPayload(players, squad),
      missing: await missingSquadPlayers(squad, players),
    };
  },

  async saveSquad(body) {
    const current = await store.getSquad();
    const payload = body || {};
    let ids = (payload.player_ids ?? current.player_ids ?? []).map(Number);
    ids = [...new Set(ids)].slice(0, 15);
    const purchase = { ...(current.purchase_prices || {}) };
    for (const pid of ids) if (!(String(pid) in purchase)) purchase[String(pid)] = null;
    const filteredPurchase = {};
    for (const [key, value] of Object.entries(purchase)) {
      if (ids.includes(Number(key))) filteredPurchase[key] = value;
    }
    const squad = await store.saveSquad({
      player_ids: ids,
      captain_id: payload.captain_id !== undefined ? payload.captain_id : current.captain_id,
      vice_id: payload.vice_id !== undefined ? payload.vice_id : current.vice_id,
      bank: Number(payload.bank !== undefined ? payload.bank : (current.bank ?? 0)),
      free_transfers: Math.trunc(Number(payload.free_transfers !== undefined ? payload.free_transfers : (current.free_transfers ?? 1))),
      purchase_prices: filteredPurchase,
      is_demo: Boolean(payload.is_demo ?? false),
    });
    if ('bank' in payload) await store.saveSettings({ bank: Number(payload.bank) });
    const [players] = await playersAndMeta();
    chipCache = { key: null, report: null };
    return { squad, validation: validateSquad(squad, players, await store.getSettings()) };
  },

  async applySquad(body) {
    const payload = body || {};
    const ids = (payload.player_ids || []).map(Number);
    if (ids.length !== 15) throw new Error('Нужно ровно 15 игроков');
    const [players] = await playersAndMeta();
    const byId = new Map(players.map((p) => [Number(p.player_id), p]));
    const current = await store.getSquad();
    const oldPurchase = current.purchase_prices || {};
    const purchase = {};
    for (const pid of ids) {
      if (!byId.has(pid)) continue;
      purchase[String(pid)] = oldPurchase[String(pid)] || Number(byId.get(pid).now_cost);
    }
    const squad = await store.saveSquad({
      player_ids: ids,
      captain_id: payload.captain_id ?? null,
      vice_id: payload.vice_id ?? null,
      bank: Math.max(0, Number(payload.bank ?? 0)),
      free_transfers: Math.trunc(Number(payload.free_transfers ?? 1)),
      purchase_prices: purchase,
      is_demo: false,
    });
    await store.saveSettings({ bank: squad.bank });
    chipCache = { key: null, report: null };
    return { squad, validation: validateSquad(squad, players, await store.getSettings()) };
  },

  async demoSquad() {
    const [players, meta] = await playersAndMeta();
    const settings = await store.getSettings();
    const highs = await loadSolver();
    const result = await buildDemoSquad(players, settings, meta.games_played || 1, highs);
    if (result.status !== 'optimal') throw new Error('Не удалось собрать демонстрационный состав');
    const squad = await store.saveSquad({
      player_ids: result.players.map((p) => p.player_id),
      captain_id: result.captain_id,
      vice_id: result.vice_id,
      bank: Math.round((result.budget_left || 0) * 10) / 10,
      free_transfers: 1,
      purchase_prices: {},
      is_demo: true,
    });
    await store.saveSettings({ bank: squad.bank });
    chipCache = { key: null, report: null };
    return { squad };
  },

  async playerDetail(id) {
    const playerId = Number(id);
    const [players, meta] = await playersAndMeta();
    const player = players.find((p) => Number(p.player_id) === playerId);
    if (!player) throw new Error('Игрок не найден в активной загрузке');
    const settings = await store.getSettings();
    const history = [];
    for (const snap of await store.listSnapshots()) {
      const rows = await store.loadPlayers(snap.id);
      const row = rows.find((r) => Number(r.player_id) === playerId);
      if (!row) continue;
      const [enriched] = computeMetrics(rows, settings);
      const item = enriched.find((e) => Number(e.player_id) === playerId);
      history.push({
        snapshot_id: snap.id,
        label: (snap.extracted_at || snap.uploaded_at || '').slice(0, 10),
        filename: snap.filename,
        cost: row.now_cost ?? null,
        form: row.form ?? null,
        total_points: row.total_points ?? null,
        selected_by_percent: row.selected_by_percent ?? null,
        ep_next: item ? Math.round(Number(item.ep_next) * 100) / 100 : null,
        minutes: row.minutes ?? null,
        news: row.news || '',
      });
    }
    history.reverse();
    return { player, history, model_meta: meta };
  },

  async upload(file) {
    const parsed = await readUpload(file);
    const previous = await store.loadPlayers();
    const previousSnapshot = await currentSnapshot();
    const id = await store.createSnapshot(parsed);
    await store.setActiveSnapshotId(id);
    metricCache.clear();
    chipCache = { key: null, report: null };
    let diff = null;
    if (previous.length) {
      diff = compareSnapshots(
        previous, parsed.rows,
        previousSnapshot ? previousSnapshot.filename : 'прошлая загрузка',
        parsed.filename,
      );
    }
    const [players, modelMeta] = await playersAndMeta();
    const squad = await store.getSquad();
    return {
      snapshot_id: id,
      snapshot: (await store.listSnapshots()).find((s) => s.id === id),
      diff,
      warnings: parsed.warnings,
      players,
      model_meta: modelMeta,
      squad_validation: validateSquad(squad, players, await store.getSettings()),
      clubs: sortedUnique(players.map((p) => p.club_name)),
      missing_squad_players: await missingSquadPlayers(squad, players),
    };
  },

  async snapshots() {
    return { snapshots: await store.listSnapshots(), active_id: await store.getActiveSnapshotId() };
  },

  async activate(id) {
    const known = new Set((await store.listSnapshots()).map((s) => s.id));
    if (!known.has(Number(id))) throw new Error('Загрузка не найдена');
    await store.setActiveSnapshotId(Number(id));
    metricCache.clear();
    chipCache = { key: null, report: null };
    const [players, modelMeta] = await playersAndMeta();
    const squad = await store.getSquad();
    return {
      active_id: Number(id),
      players,
      model_meta: modelMeta,
      squad_validation: validateSquad(squad, players, await store.getSettings()),
      clubs: sortedUnique(players.map((p) => p.club_name)),
      missing_squad_players: await missingSquadPlayers(squad, players),
    };
  },

  async removeSnapshot(id) {
    const snapshots = await store.listSnapshots();
    if (snapshots.length <= 1) throw new Error('Нельзя удалить единственную загрузку');
    await store.deleteSnapshot(Number(id));
    if ((await store.getActiveSnapshotId()) === Number(id)) {
      const remaining = await store.listSnapshots();
      await store.setActiveSnapshotId(remaining[0].id);
    }
    metricCache.clear();
    chipCache = { key: null, report: null };
    return { snapshots: await store.listSnapshots(), active_id: await store.getActiveSnapshotId() };
  },

  async diff(from, to) {
    const known = new Map((await store.listSnapshots()).map((s) => [s.id, s]));
    if (!known.has(Number(from)) || !known.has(Number(to))) throw new Error('Загрузка не найдена');
    const older = await store.loadPlayers(Number(from));
    const newer = await store.loadPlayers(Number(to));
    return compareSnapshots(older, newer, known.get(Number(from)).filename, known.get(Number(to)).filename);
  },

  async exportCsv(players) {
    const lines = [['Игрок', 'Клуб', 'Позиция', 'Цена', 'Роль', 'Капитан', 'Прогноз', 'Форма']];
    for (const p of players || []) {
      lines.push([
        p.name, p.club, p.position, p.cost,
        p.role === 'starter' ? 'основа' : 'запас',
        p.captain ? 'К' : p.vice ? 'ВК' : '',
        p.ep, p.form,
      ]);
    }
    return `\uFEFF${lines.map((row) => row.map(csvCell).join(';')).join('\r\n')}\r\n`;
  },

  async storage() {
    return store.storageStats();
  },

  async wipe() {
    await store.wipeAll();
    metricCache.clear();
    chipCache = { key: null, report: null };
    return impl.init();
  },
};

/* Первый запуск: профиль и встроенный CSV. Все методы ждут эту подготовку,
   поэтому app.js может вызывать bootstrap() сразу после загрузки страницы. */
const ready = (async () => {
  try {
    return await store.ensureSeed(BUNDLED_CSV.href, parseBundled);
  } catch (err) {
    console.warn('FPL Helper: не удалось подготовить хранилище', err);
    return null;
  }
})();

const api = {};
for (const [name, fn] of Object.entries(impl)) {
  api[name] = async (...args) => {
    await ready;
    return fn.apply(impl, args);
  };
}

window.api = api;

export default api;
