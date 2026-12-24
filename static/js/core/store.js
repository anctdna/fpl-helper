/* Browser persistence — IndexedDB twin of app/db.py.
 *
 * Same data model as SQLite: global snapshots + per-profile settings, squad and
 * chips. The API is asynchronous because IndexedDB is, everything else mirrors
 * the Python function names so the two implementations stay comparable. */

import { DEFAULT_SETTINGS, EMPTY_SQUAD } from './config.js';

const DB_NAME = 'fpl-helper';
const DB_VERSION = 1;
const GLOBAL_KEYS = new Set(['active_snapshot_id', 'active_profile_id']);
export const DEFAULT_PROFILE_NAME = 'Моя команда';
export const CHIP_STATUSES = ['available', 'planned', 'used'];

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('snapshots')) {
        db.createObjectStore('snapshots', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('profiles')) {
        db.createObjectStore('profiles', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: ['profile_id', 'key'] });
      }
      if (!db.objectStoreNames.contains('squads')) db.createObjectStore('squads', { keyPath: 'profile_id' });
      if (!db.objectStoreNames.contains('chips')) {
        db.createObjectStore('chips', { keyPath: ['profile_id', 'chip', 'period'] });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB недоступен'));
    request.onblocked = () => reject(new Error('Хранилище занято другой вкладкой — закройте её и попробуйте снова.'));
  });
  return dbPromise;
}

/* Обработчики ставим до запросов: иначе IndexedDB успевает завершить
   транзакцию раньше, чем мы подпишемся на её oncomplete. */
function txDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Транзакция отменена'));
  });
}

function done(transaction, result) {
  return txDone(transaction).then(() => result);
}

const req = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function store(name, mode = 'readonly') {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

async function get(storeName, key) {
  return req((await store(storeName)).get(key));
}

async function getAll(storeName) {
  return req((await store(storeName)).getAll());
}

async function put(storeName, value) {
  const tx = (await openDb()).transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  return done(tx, value);
}

async function del(storeName, key) {
  const tx = (await openDb()).transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  return done(tx, undefined);
}

async function getAllByProfile(storeName, profileId) {
  const all = await getAll(storeName);
  return all.filter((item) => item.profile_id === profileId);
}

async function getKv(key) {
  const row = await get('kv', key);
  return row ? row.value : null;
}

async function setKv(key, value) {
  await put('kv', { key, value });
  return value;
}

/* ---------------------------------------------------------------- snapshots */

export async function createSnapshot(parsed) {
  const db = await openDb();
  const tx = db.transaction('snapshots', 'readwrite');
  const finished = txDone(tx);
  const objectStore = tx.objectStore('snapshots');
  const request = objectStore.add({
    filename: parsed.filename,
    uploaded_at: parsed.uploaded_at,
    extracted_at: parsed.extracted_at ?? null,
    player_count: parsed.rows.length,
    columns: parsed.columns,
    warnings: parsed.warnings,
    checksum: parsed.checksum,
    rows: parsed.rows,
  });
  const id = await req(request);
  await finished;
  return id;
}

export async function listSnapshots() {
  const rows = await getAll('snapshots');
  return rows
    .sort((a, b) => b.id - a.id)
    .map((r) => ({
      id: r.id,
      filename: r.filename,
      uploaded_at: r.uploaded_at,
      extracted_at: r.extracted_at,
      player_count: r.player_count,
      columns: r.columns,
      warnings: r.warnings,
      checksum: r.checksum,
    }));
}

export async function deleteSnapshot(id) {
  await del('snapshots', id);
}

export async function getActiveSnapshotId() {
  const value = await getKv('active_snapshot_id');
  const snapshots = await listSnapshots();
  if (value && snapshots.some((s) => s.id === value)) return value;
  return snapshots.length ? snapshots[0].id : null;
}

export async function setActiveSnapshotId(id) {
  await setKv('active_snapshot_id', id);
}

export async function loadPlayersFromAnySnapshot(playerId) {
  const pid = Math.trunc(Number(playerId));
  for (const snapshot of await listSnapshots()) {
    const row = (await loadPlayers(snapshot.id)).find((r) => Math.trunc(Number(r.player_id)) === pid);
    if (row) return row;
  }
  return null;
}

export async function loadPlayers(snapshotId = null) {
  const sid = snapshotId ?? await getActiveSnapshotId();
  if (!sid) return [];
  const row = await get('snapshots', sid);
  return row ? clone(row.rows) : [];
}

/* ----------------------------------------------------------------- profiles */

async function profileList() {
  const [profiles, squads, chips] = await Promise.all([
    getAll('profiles'), getAll('squads'), getAll('chips'),
  ]);
  const activeId = await getActiveProfileId();
  return profiles
    .sort((a, b) => a.id - b.id)
    .map((profile) => {
      const squad = { ...EMPTY_SQUAD, ...(squads.find((s) => s.profile_id === profile.id)?.data || {}) };
      return {
        id: profile.id,
        name: profile.name,
        created_at: profile.created_at,
        updated_at: profile.updated_at,
        active: profile.id === activeId,
        squad_size: (squad.player_ids || []).length,
        is_demo: Boolean(squad.is_demo),
        chips_used: chips.filter((c) => c.profile_id === profile.id && c.status === 'used').length,
      };
    });
}

export async function listProfiles() {
  return profileList();
}

export async function getActiveProfileId() {
  const stored = await getKv('active_profile_id');
  const profiles = await getAll('profiles');
  if (stored && profiles.some((p) => p.id === stored)) return stored;
  return profiles.length ? profiles.sort((a, b) => a.id - b.id)[0].id : 0;
}

export async function getActiveProfile() {
  const id = await getActiveProfileId();
  const profile = (await profileList()).find((p) => p.id === id);
  return profile || {
    id, name: DEFAULT_PROFILE_NAME, active: true, squad_size: 0, is_demo: false, chips_used: 0,
  };
}

export async function createProfile(name, copyFrom = null) {
  const label = String(name || '').trim() || DEFAULT_PROFILE_NAME;
  const stamp = now();
  const db = await openDb();
  const tx = db.transaction('profiles', 'readwrite');
  const finished = txDone(tx);
  const id = await req(tx.objectStore('profiles').add({ name: label, created_at: stamp, updated_at: stamp }));
  await finished;

  if (copyFrom) {
    const settings = await getAllByProfile('settings', copyFrom);
    const squad = await get('squads', copyFrom);
    const chips = await getAllByProfile('chips', copyFrom);
    const copyTx = (await openDb()).transaction(['settings', 'squads', 'chips'], 'readwrite');
    const copyDone = txDone(copyTx);
    for (const row of settings) copyTx.objectStore('settings').put({ ...row, profile_id: id });
    if (squad) copyTx.objectStore('squads').put({ ...squad, profile_id: id });
    for (const row of chips) copyTx.objectStore('chips').put({ ...row, profile_id: id });
    await copyDone;
  }
  return (await profileList()).find((p) => p.id === id);
}

export async function renameProfile(profileId, name) {
  const label = String(name || '').trim();
  if (!label) throw new Error('Название профиля не может быть пустым');
  const row = await get('profiles', profileId);
  if (!row) throw new Error('Профиль не найден');
  await put('profiles', { ...row, name: label.slice(0, 60), updated_at: now() });
  return (await profileList()).find((p) => p.id === profileId) || {};
}

export async function activateProfile(profileId) {
  const row = await get('profiles', profileId);
  if (!row) throw new Error('Профиль не найден');
  await put('profiles', { ...row, updated_at: now() });
  await setKv('active_profile_id', profileId);
  return getActiveProfile();
}

export async function deleteProfile(profileId) {
  const row = await get('profiles', profileId);
  if (!row) throw new Error('Профиль не найден');
  const profiles = await getAll('profiles');
  if (profiles.length <= 1) throw new Error('Нельзя удалить последний профиль');
  const wasActive = (await getActiveProfileId()) === profileId;
  const settings = await getAllByProfile('settings', profileId);
  const chips = await getAllByProfile('chips', profileId);
  const db = await openDb();
  const tx = db.transaction(['profiles', 'settings', 'squads', 'chips'], 'readwrite');
  const finished = txDone(tx);
  tx.objectStore('profiles').delete(profileId);
  for (const row of settings) tx.objectStore('settings').delete([profileId, row.key]);
  tx.objectStore('squads').delete(profileId);
  for (const row of chips) tx.objectStore('chips').delete([profileId, row.chip, row.period]);
  await finished;
  if (wasActive) {
    const remaining = (await getAll('profiles')).sort((a, b) => a.id - b.id);
    await setKv('active_profile_id', remaining[0].id);
  }
  return getActiveProfileId();
}

/* ----------------------------------------------------------------- settings */

async function readProfileSettings(profileId) {
  const rows = await getAllByProfile('settings', profileId);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function getSettings(profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const stored = await readProfileSettings(pid);
  const merged = { ...clone(DEFAULT_SETTINGS), ...stored };
  merged.fdr = { ...DEFAULT_SETTINGS.fdr, ...(stored.fdr || {}) };
  return merged;
}

export async function saveSettings(patch, profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const current = { ...(await getSettings(pid)), ...patch };
  const profile = await get('profiles', pid);
  const db = await openDb();
  const tx = db.transaction(['settings', 'profiles'], 'readwrite');
  const finished = txDone(tx);
  const objectStore = tx.objectStore('settings');
  for (const [key, value] of Object.entries(current)) {
    if (GLOBAL_KEYS.has(key)) continue;
    objectStore.put({ profile_id: pid, key, value: clone(value) });
  }
  if (profile) tx.objectStore('profiles').put({ ...profile, updated_at: now() });
  await finished;
  return getSettings(pid);
}

export async function replaceSettings(settings, profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const clean = Object.entries(settings || {}).filter(([key]) => !GLOBAL_KEYS.has(key));
  const existing = await getAllByProfile('settings', pid);
  const profile = await get('profiles', pid);
  const db = await openDb();
  const tx = db.transaction(['settings', 'profiles'], 'readwrite');
  const finished = txDone(tx);
  const objectStore = tx.objectStore('settings');
  for (const row of existing) objectStore.delete([pid, row.key]);
  for (const [key, value] of clean) objectStore.put({ profile_id: pid, key, value: clone(value) });
  if (profile) tx.objectStore('profiles').put({ ...profile, updated_at: now() });
  await finished;
  return getSettings(pid);
}

/* -------------------------------------------------------------------- squad */

export async function getSquad(profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const row = await get('squads', pid);
  return { ...clone(EMPTY_SQUAD), ...(row ? row.data : {}) };
}

export async function saveSquad(squad, profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const clean = { ...clone(EMPTY_SQUAD), ...clone(squad) };
  const profile = await get('profiles', pid);
  const db = await openDb();
  const tx = db.transaction(['squads', 'profiles'], 'readwrite');
  const finished = txDone(tx);
  tx.objectStore('squads').put({ profile_id: pid, data: clean });
  if (profile) tx.objectStore('profiles').put({ ...profile, updated_at: now() });
  await finished;
  return clean;
}

/* -------------------------------------------------------------------- chips */

export async function listChips(profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const rows = await getAllByProfile('chips', pid);
  return rows
    .sort((a, b) => (a.period - b.period) || a.chip.localeCompare(b.chip))
    .map(({ profile_id: _ignored, ...rest }) => rest);
}

export async function saveChip(chip, period, status, gameweek = null, note = null, profileId = null) {
  if (!CHIP_STATUSES.includes(status)) throw new Error(`Неизвестный статус чипа: ${status}`);
  const pid = profileId ?? await getActiveProfileId();
  const stamp = now();
  const row = {
    profile_id: pid,
    chip,
    period: Math.trunc(period),
    status,
    gameweek: status === 'available' ? null : gameweek,
    note,
    updated_at: stamp,
  };
  const profile = await get('profiles', pid);
  const db = await openDb();
  const tx = db.transaction(['chips', 'profiles'], 'readwrite');
  const finished = txDone(tx);
  tx.objectStore('chips').put(row);
  if (profile) tx.objectStore('profiles').put({ ...profile, updated_at: stamp });
  await finished;
  const { profile_id: _ignored, ...rest } = row;
  return rest;
}

export async function resetChips(profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const rows = await getAllByProfile('chips', pid);
  const db = await openDb();
  const tx = db.transaction('chips', 'readwrite');
  const finished = txDone(tx);
  for (const row of rows) tx.objectStore('chips').delete([pid, row.chip, row.period]);
  await finished;
}

/* ------------------------------------------------------------ export/import */

export async function exportProfile(profileId = null) {
  const pid = profileId ?? await getActiveProfileId();
  const profile = (await profileList()).find((p) => p.id === pid);
  if (!profile) throw new Error('Профиль не найден');
  const settings = await getSettings(pid);
  delete settings.active_snapshot_id;
  return {
    format: 'fpl-helper-profile',
    version: 1,
    exported_at: now(),
    profile: { name: profile.name, created_at: profile.created_at },
    settings,
    squad: await getSquad(pid),
    chips: await listChips(pid),
  };
}

export async function exportAllProfiles() {
  const profiles = [];
  for (const profile of await profileList()) {
    const data = await exportProfile(profile.id);
    profiles.push({ ...data, active: profile.active });
  }
  return {
    format: 'fpl-helper-backup',
    version: 1,
    exported_at: now(),
    profiles,
    snapshots: (await listSnapshots()).map((s) => ({
      id: s.id, filename: s.filename, uploaded_at: s.uploaded_at,
      extracted_at: s.extracted_at, player_count: s.player_count,
    })),
    active_snapshot_id: await getActiveSnapshotId(),
  };
}

async function applyPayload(profileId, payload, { replace }) {
  const settings = payload.settings || {};
  const squad = payload.squad || {};
  const chips = payload.chips || [];
  if (replace) {
    await replaceSettings(settings, profileId);
    await saveSquad({ ...EMPTY_SQUAD, ...squad }, profileId);
    await resetChips(profileId);
  } else {
    if (Object.keys(settings).length) await saveSettings(settings, profileId);
    if (Object.keys(squad).length) {
      await saveSquad({ ...(await getSquad(profileId)), ...squad }, profileId);
    }
  }
  for (const chip of chips) {
    try {
      await saveChip(
        String(chip.chip), Number(chip.period), String(chip.status || 'available'),
        chip.gameweek ?? null, chip.note ?? null, profileId,
      );
    } catch (err) {
      // Ignore malformed chip rows, like the Python importer does.
    }
  }
}

export async function importProfile(payload, name = null, profileId = null) {
  if (!['fpl-helper-profile', 'fpl-helper-backup'].includes(payload?.format)) {
    throw new Error('Неизвестный формат файла: ожидается выгрузка FPL Helper');
  }
  let data = payload;
  if (payload.format === 'fpl-helper-backup') {
    const profiles = payload.profiles || [];
    if (!profiles.length) throw new Error('В резервной копии нет профилей');
    data = profiles[0];
  }
  if (typeof data.settings !== 'object' && !data.squad) {
    throw new Error('В файле нет данных состава');
  }
  if (profileId !== null) {
    const renamed = name || data.profile?.name;
    if (renamed) await renameProfile(profileId, renamed);
    await applyPayload(profileId, data, { replace: true });
    return (await profileList()).find((p) => p.id === profileId);
  }
  const label = name || data.profile?.name || 'Импортированная команда';
  const created = await createProfile(label);
  await applyPayload(created.id, data, { replace: true });
  return (await profileList()).find((p) => p.id === created.id);
}

/* --------------------------------------------------------------------- init */

/** First-run seed: one profile and the bundled dataset as the active snapshot. */
export async function ensureSeed(bundledUrl = '../data/fpl_player_statistics.csv', parseCsv = null) {
  const profiles = await getAll('profiles');
  if (!profiles.length) {
    await createProfile(DEFAULT_PROFILE_NAME);
  }
  const snapshots = await listSnapshots();
  if (snapshots.length) {
    if (!(await getKv('active_snapshot_id'))) await setActiveSnapshotId(snapshots[0].id);
    return { seeded: false, snapshots: snapshots.length };
  }
  if (!bundledUrl || !parseCsv) return { seeded: false, snapshots: 0 };
  try {
    const response = await fetch(bundledUrl);
    if (!response.ok) return { seeded: false, snapshots: 0 };
    const buffer = new Uint8Array(await response.arrayBuffer());
    const parsed = await parseCsv(buffer, 'fpl_player_statistics.csv');
    const id = await createSnapshot(parsed);
    await setActiveSnapshotId(id);
    return { seeded: true, snapshot: id };
  } catch (err) {
    console.warn('Не удалось загрузить стартовый CSV', err);
    return { seeded: false, snapshots: 0, error: String(err) };
  }
}

/** Wipe every profile, snapshot and setting (Settings → полный сброс). */
export async function wipeAll() {
  const db = await openDb();
  const tx = db.transaction(['kv', 'snapshots', 'profiles', 'settings', 'squads', 'chips'], 'readwrite');
  for (const name of ['kv', 'snapshots', 'profiles', 'settings', 'squads', 'chips']) tx.objectStore(name).clear();
  await done(tx, undefined);
}

export async function storageStats() {
  const [snapshots, profiles] = await Promise.all([getAll('snapshots'), getAll('profiles')]);
  let bytes = 0;
  for (const snapshot of snapshots) bytes += JSON.stringify(snapshot).length;
  const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  return {
    snapshots: snapshots.length,
    profiles: profiles.length,
    bytes,
    quota: estimate?.quota ?? null,
    usage: estimate?.usage ?? null,
  };
}
