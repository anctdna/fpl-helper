/* Betting-odds difficulty — the browser twin of app/odds.py. */

export const NEUTRAL_PROB = 0.36;
export const LOGIT_NEUTRAL = Math.log(NEUTRAL_PROB / (1 - NEUTRAL_PROB));
export const ODDS_SENSITIVITY = 0.30;
export const ATTACK_MIN = 0.55;
export const ATTACK_MAX = 2.0;

export const ALIASES = {
  manutd: 'Man Utd', manunited: 'Man Utd', mufc: 'Man Utd',
  mancity: 'Man City', manchestercity: 'Man City', mci: 'Man City',
  spurs: 'Spurs', tottenham: 'Spurs', thfc: 'Spurs',
  nottmforest: "Nott'm Forest", nottinghamforest: "Nott'm Forest", forest: "Nott'm Forest",
  brighton: 'Brighton', brightonhovealbion: 'Brighton',
  newcastle: 'Newcastle', newcastleunited: 'Newcastle',
  crystalpalace: 'Crystal Palace', palace: 'Crystal Palace',
  astonvilla: 'Aston Villa', villa: 'Aston Villa',
  leedsunited: 'Leeds', leeds: 'Leeds',
  ipswichtown: 'Ipswich Town', ipswich: 'Ipswich Town',
  coventrycity: 'Coventry City', coventry: 'Coventry City',
  hullcity: 'Hull City', hull: 'Hull City',
  sunderland: 'Sunderland', bournemouth: 'Bournemouth', brentford: 'Brentford',
  fulham: 'Fulham', everton: 'Everton', arsenal: 'Arsenal', chelsea: 'Chelsea',
  liverpool: 'Liverpool',
};

const norm = (value) => String(value).toLowerCase().replace(/[^a-z0-9]/g, '');

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function resolveClub(token, clubs) {
  const key = norm(token);
  if (!key) return null;
  const normalised = new Map(clubs.map((club) => [norm(club), club]));
  if (normalised.has(key)) return normalised.get(key);
  const alias = ALIASES[key];
  if (alias && clubs.includes(alias)) return alias;
  for (const club of clubs) {
    if (norm(club) === norm(alias || '')) return club;
  }
  const prefix = clubs.filter((c) => norm(c).startsWith(key) || key.startsWith(norm(c)));
  if (prefix.length === 1) return prefix[0];
  const contains = clubs.filter((c) => key.includes(norm(c)) || norm(c).includes(key));
  if (contains.length === 1) return contains[0];
  return null;
}

/** Returns [attackMultiplier, xgcMultiplier, impliedProbability|null]. */
export function multiplier(value, mode, strength, defenceWeight) {
  if (value === null || value === undefined || value === '') return [1.0, 1.0, null];
  const number = Number(String(value).replace(',', '.'));
  if (!Number.isFinite(number)) return [1.0, 1.0, null];
  let probability = null;
  let raw;
  if (mode === 'direct') {
    raw = clamp(number, 0.4, 2.0);
  } else {
    const decimalOdds = clamp(number, 1.01, 30.0);
    probability = clamp(1.0 / decimalOdds, 0.03, 0.85);
    const edge = Math.log(probability / (1 - probability)) - LOGIT_NEUTRAL;
    raw = Math.exp(edge * ODDS_SENSITIVITY);
  }
  raw = clamp(raw, ATTACK_MIN, ATTACK_MAX);
  const attack = clamp(1.0 + (raw - 1.0) * strength, 0.45, 2.2);
  const inverse = 1.0 / raw;
  const defence = clamp(1.0 + (inverse - 1.0) * strength * defenceWeight, 0.45, 2.0);
  return [attack, defence, probability];
}

export function impliedProbability(value, mode) {
  if (value === null || value === undefined || value === '' || mode === 'direct') return null;
  const number = Number(String(value).replace(',', '.'));
  if (!Number.isFinite(number)) return null;
  return clamp(1.0 / clamp(number, 1.01, 30.0), 0.03, 0.85);
}

export function cleanOdds(values, clubs, mode) {
  const [low, high] = mode === 'win' ? [1.01, 30.0] : [0.4, 2.0];
  const known = new Set(clubs);
  const result = {};
  for (const [club, value] of Object.entries(values || {})) {
    if (!known.has(club) || value === null || value === undefined || value === '') continue;
    const number = Number(String(value).replace(',', '.'));
    if (!Number.isFinite(number)) continue;
    result[club] = Math.round(clamp(number, low, high) * 1000) / 1000;
  }
  return result;
}

export function convertValues(values, oldMode, newMode, strength, defenceWeight) {
  if (oldMode === newMode) return values;
  const result = {};
  for (const [club, value] of Object.entries(values || {})) {
    if (newMode === 'direct') {
      const [attack] = multiplier(value, oldMode, strength, defenceWeight);
      result[club] = Math.round(attack * 1000) / 1000;
    } else {
      const raw = clamp(Number(value), ATTACK_MIN, ATTACK_MAX);
      const edge = Math.log(raw) / ODDS_SENSITIVITY;
      const logitP = edge + LOGIT_NEUTRAL;
      const p = clamp(1.0 / (1.0 + Math.exp(-logitP)), 0.03, 0.85);
      result[club] = Math.round((1.0 / p) * 100) / 100;
    }
  }
  return result;
}

const LINE = /^\s*(.+?)[\s;:,\t]+([0-9]+[.,][0-9]+|[0-9]+)\s*$/;

export function parseOddsText(text, clubs, mode) {
  const parsed = {};
  const problems = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(LINE);
    if (!match) {
      problems.push(`Не разобрана строка: «${line}»`);
      continue;
    }
    const club = resolveClub(match[1], clubs);
    if (!club) {
      problems.push(`Неизвестная команда: «${match[1].trim()}»`);
      continue;
    }
    const value = Number(match[2].replace(',', '.'));
    if (!Number.isFinite(value)) {
      problems.push(`Неверное число: «${line}»`);
      continue;
    }
    const cleaned = cleanOdds({ [club]: value }, clubs, mode);
    if (!(club in cleaned)) {
      problems.push(`Коэффициент вне диапазона: «${line}»`);
      continue;
    }
    parsed[club] = cleaned[club];
  }
  return [parsed, problems];
}
