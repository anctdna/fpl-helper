/* Explainable expected-points model — the browser twin of app/model.py.
 *
 * The CSV holds season totals and per-90 expected stats. We rebuild what a
 * player is expected to score in a future gameweek with the real FPL scoring
 * rules, then blend that with FPL's own form and points-per-game. Betting odds
 * add a separate layer for the NEXT match only.
 */

import {
  APPEARANCE_POINTS, ASSIST_POINTS, CS_POINTS, DEF_CONTRIB_THRESHOLD, GOAL_POINTS,
  HORIZONS, NUMERIC_COLUMNS, SAVES_PER_POINT,
} from './config.js';
import { multiplier } from './odds.js';
import { clip, median, num, unique } from './math.js';

const MODEL_COLUMNS = [
  'player_id', 'player_name', 'club_name', 'position_name', 'now_cost',
  'selected_by_percent', 'minutes', 'starts', 'goals_scored', 'assists',
  'clean_sheets', 'goals_conceded', 'saves', 'bonus', 'bps', 'ict_index',
  'form', 'total_points', 'event_points', 'points_per_game', 'news',
  'expected_goals', 'expected_assists', 'expected_goals_conceded',
  'defensive_contribution', 'transfers_in_event', 'transfers_out_event',
  'cost_change_event', 'cost_change_start', 'yellow_cards', 'red_cards',
  'penalties_order', 'corners_and_indirect_freekicks_order',
  'direct_freekicks_order', 'dreamteam_count',
];

const TEXT_COLUMNS = ['player_name', 'club_name', 'position_name', 'news'];

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

/** Normalise loose CSV records into the numeric/text shape the model expects. */
export function toFrame(rows) {
  return rows.map((raw) => {
    const row = { ...raw };
    for (const col of NUMERIC_COLUMNS) row[col] = num(row[col], 0);
    for (const col of MODEL_COLUMNS) if (row[col] === undefined) row[col] = 0;
    for (const col of TEXT_COLUMNS) row[col] = row[col] === null || row[col] === undefined ? '' : String(row[col]);
    row.player_id = Math.trunc(num(row.player_id, 0));
    row.now_cost = clip(num(row.now_cost, 0), 3.0, 20.0);
    return row;
  });
}

export function gamesPlayed(df) {
  if (!df.length) return 1;
  return Math.max(1, Math.round(Math.max(...df.map((r) => num(r.minutes))) / 90));
}

function referenceDate(rows) {
  for (const row of rows.slice(0, 5)) {
    const value = row && row.extracted_at;
    if (!value) continue;
    const parsed = new Date(String(value).replace(' ', 'T'));
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function newsProbability(news, reference) {
  if (!news) return 1.0;
  const pct = String(news).match(/(\d+)\s*%/i);
  if (pct) return clip(Number(pct[1]) / 100, 0, 1);

  const lowered = String(news).toLowerCase();
  const dayMonth = news.match(/Expected back\s+(\d{1,2}\s+\w+)/i);
  if (dayMonth) {
    const parts = dayMonth[1].trim().split(/\s+/);
    const day = Number(parts[0]);
    const month = MONTHS[String(parts[1] || '').toLowerCase().replace(/\.$/, '')];
    if (Number.isFinite(day) && month !== undefined) {
      let year = reference.getUTCFullYear();
      let candidate = new Date(Date.UTC(year, month, day));
      if (candidate.getTime() < reference.getTime() - 180 * 86400000) {
        year += 1;
        candidate = new Date(Date.UTC(year, month, day));
      }
      const days = Math.round((candidate.getTime() - reference.getTime()) / 86400000);
      return days <= 7 ? 0.45 : 0.02;
    }
    return 0.02;
  }
  const iso = news.match(/(\d{4}-\d{2}-\d{2})/);
  if (iso) {
    const candidate = new Date(`${iso[1]}T00:00:00Z`);
    if (!Number.isNaN(candidate.getTime())) {
      const days = Math.round((candidate.getTime() - reference.getTime()) / 86400000);
      return days <= 7 ? 0.45 : 0.02;
    }
    return 0.02;
  }
  const hopeless = ['unknown return', 'suspended', 'joined', 'not included', 'injury', 'illness', 'unavailable'];
  if (hopeless.some((word) => lowered.includes(word))) return 0.02;
  if (['doubt', 'late call', 'knock'].some((word) => lowered.includes(word))) return 0.55;
  return 1.0;
}

/** Per-90 rate with a floor on the sample and shrinkage to the position median. */
function shrunkRate(df, totalCol, cap, k = 2.0) {
  const n90 = df.map((r) => num(r.n90));
  const raw = df.map((r, i) => clip(num(r[totalCol]) / Math.max(n90[i], 0.7), 0, cap));
  const result = [...raw];
  const enough = df.map((r) => num(r.minutes) >= 180);
  for (const pos of unique(df.map((r) => r.position_name))) {
    const mask = df.map((r) => r.position_name === pos);
    const regulars = mask.map((m, i) => m && enough[i]);
    const baseline = regulars.some((v) => v)
      ? median(raw.filter((_, i) => regulars[i]))
      : median(raw.filter((_, i) => mask[i]));
    const target = clip(baseline, 0, cap);
    mask.forEach((inside, i) => {
      if (!inside) return;
      const weight = n90[i] / (n90[i] + k);
      result[i] = weight * raw[i] + (1 - weight) * target;
    });
  }
  return result;
}

function normaliseWeights(a, b, c) {
  const total = Math.max(1e-6, Math.abs(a) + Math.abs(b) + Math.abs(c));
  return [Math.abs(a) / total, Math.abs(b) / total, Math.abs(c) / total];
}

/** Shared preprocessing for both the projection and the betting-odds report. */
function baseContext(rows, settings) {
  const df = toFrame(rows);
  const games = gamesPlayed(df);
  const n = df.length;
  if (!n) return { df, ctx: null };

  df.forEach((r) => { r.n90 = num(r.minutes) / 90.0; });
  const reference = referenceDate(rows);

  const fdrMap = settings.fdr || {};
  const fdr = df.map((r) => clip(num(fdrMap[r.club_name] ?? 3, 3), 1, 5));
  const fdrStrength = num(settings.fdr_strength, 1.0);

  const startsRatio = df.map((r) => clip(num(r.starts) / Math.max(games, 1), 0, 1.2));
  const reliability = startsRatio.map((v) => clip(0.12 + 0.98 * v, 0.05, 1.0));
  const newsProb = df.map((r) => newsProbability(String(r.news || ''), reference));
  let availability = reliability.map((v, i) => Math.min(v, newsProb[i]));
  availability = availability.map((v, i) => (num(df[i].minutes) <= 0 ? Math.min(v, 0.15) : v));

  const xg90 = shrunkRate(df, 'expected_goals', 1.8);
  const xa90 = shrunkRate(df, 'expected_assists', 1.2);
  const saves90 = shrunkRate(df, 'saves', 8.0);
  const dc90 = shrunkRate(df, 'defensive_contribution', 30.0);
  const bonus90 = shrunkRate(df, 'bonus', 3.0);
  df.forEach((r) => { r._cards = num(r.yellow_cards) + 3 * num(r.red_cards) + 2 * num(r.own_goals); });
  const cards90 = shrunkRate(df, '_cards', 2.0);

  const hasXgc = rows.slice(0, 10).some((r) => r && r.expected_goals_conceded !== null
    && r.expected_goals_conceded !== undefined && r.expected_goals_conceded !== '')
    && df.reduce((acc, r) => acc + num(r.expected_goals_conceded), 0) > 0;
  const xgcRaw = df.map((r) => clip(
    num(hasXgc ? r.expected_goals_conceded : r.goals_conceded) / Math.max(num(r.n90), 0.7),
    0.35, 3.5,
  ));
  const regular = df.map((r) => num(r.minutes) >= 180);
  const teamXgc = new Map();
  for (const club of unique(df.map((r) => r.club_name))) {
    const values = xgcRaw.filter((_, i) => regular[i] && df[i].club_name === club);
    if (values.length) teamXgc.set(club, median(values));
  }
  const globalXgc = regular.some((v) => v) ? median(xgcRaw.filter((_, i) => regular[i])) : 1.4;
  let xgc90 = df.map((r) => clip(teamXgc.has(r.club_name) ? teamXgc.get(r.club_name) : globalXgc, 0.35, 3.5));
  if (!regular.some((v) => v)) xgc90 = new Array(n).fill(1.4);

  const pos = df.map((r) => r.position_name);
  const goalPts = pos.map((p) => GOAL_POINTS[p] ?? 5);
  const csPts = pos.map((p) => CS_POINTS[p] ?? 0);
  const isGk = pos.map((p) => p === 'GKP');
  const isDef = pos.map((p) => p === 'GKP' || p === 'DEF');
  const dcThreshold = pos.map((p) => DEF_CONTRIB_THRESHOLD[p] ?? 12.0);

  const setpiece = df.map((r) => {
    let value = 0;
    const pens = num(r.penalties_order);
    value += pens === 1 ? 0.28 : pens === 2 ? 0.10 : 0.0;
    if (num(r.corners_and_indirect_freekicks_order) === 1) value += 0.12;
    if (num(r.direct_freekicks_order) === 1) value += 0.08;
    return Math.min(value, 0.45);
  });

  const partsFor = (fdrScale) => {
    const attackFdr = fdr.map((f) => 1.0 + (3.0 - f) * 0.07 * fdrStrength * fdrScale);
    const xgcFdr = xgc90.map((v, i) => clip(
      v * (1.0 + (fdr[i] - 3.0) * 0.18 * fdrStrength * fdrScale), 0.25, 4.5,
    ));
    const pCs = xgcFdr.map((v) => Math.exp(-v));
    const parts = {
      'Выход на поле': availability.map((a) => APPEARANCE_POINTS * a),
      'Голы (xG)': xg90.map((v, i) => goalPts[i] * v * attackFdr[i] * availability[i]),
      'Ассисты (xA)': xa90.map((v, i) => ASSIST_POINTS * v * attackFdr[i] * availability[i]),
      'Сухие матчи': pCs.map((p, i) => csPts[i] * p * availability[i]),
      'Пропущенные': xgcFdr.map((v, i) => -0.5 * v * availability[i] * (isDef[i] ? 1 : 0)),
      'Сейвы': saves90.map((v, i) => (v / SAVES_PER_POINT) * availability[i] * (isGk[i] ? 1 : 0)),
      'Бонусы': bonus90.map((v, i) => v * 0.75 * availability[i]),
      'Оборонительный вклад': dc90.map((v, i) => Math.min(1.0, v / dcThreshold[i]) * availability[i]),
      'Карточки': cards90.map((v, i) => -0.45 * v * availability[i]),
      'Стандарты': setpiece.map((v, i) => v * availability[i]),
    };
    return { parts, xgcFdr, pCs };
  };

  const { parts, xgcFdr, pCs } = partsFor(1.0);
  const { parts: partsSeason } = partsFor(0.5);

  const sumParts = (bag) => {
    const labels = Object.keys(bag);
    return df.map((_, i) => labels.reduce((acc, label) => acc + bag[label][i], 0));
  };

  return {
    df,
    ctx: {
      games, n, availability, reliability, newsProb, xg90, xa90, xgc90,
      saves90, dc90, bonus90, pos, goalPts, csPts, isGk, isDef, fdr,
      parts, baseEp: sumParts(parts), baseEpSeason: sumParts(partsSeason),
      xgcFdr, pCs,
    },
  };
}

/** Team coefficient → per-player expected-points adjustment. */
function oddsEffects(df, ctx, settings) {
  const n = ctx.n;
  const games = ctx.games;
  const clubs = df.map((r) => r.club_name);
  const oddsMap = settings.odds || {};
  const mode = settings.odds_mode || 'win';
  const strength = num(settings.odds_strength, 1.0);
  const defenceWeight = num(settings.odds_defence_weight, 0.7);
  const gamma = num(settings.odds_concentration, 0.65);

  const deltaAttack = new Array(n).fill(0);
  const deltaDefence = new Array(n).fill(0);
  const clubInfo = [];

  const allocate = (weights) => {
    let total = weights.reduce((a, b) => a + b, 0);
    let source = weights;
    if (total <= 1e-9) {
      source = new Array(weights.length).fill(1);
      total = source.length;
    }
    const share = source.map((w) => w / total);
    const blended = share.map((s) => (1.0 - gamma) / share.length + gamma * s);
    const blendedTotal = blended.reduce((a, b) => a + b, 0);
    return blended.map((v) => v / blendedTotal);
  };

  for (const club of unique(clubs)) {
    const idx = clubs.map((c, i) => (c === club ? i : -1)).filter((i) => i >= 0);
    const value = oddsMap[club];
    const [attack, defence, probability] = multiplier(value, mode, strength, defenceWeight);

    let xgSum = idx.reduce((acc, i) => acc + num(df[i].expected_goals), 0);
    if (xgSum <= 0.01) xgSum = idx.reduce((acc, i) => acc + num(df[i].goals_scored), 0);
    let xaSum = idx.reduce((acc, i) => acc + num(df[i].expected_assists), 0);
    if (xaSum <= 0.01) xaSum = idx.reduce((acc, i) => acc + num(df[i].assists), 0);
    const teamXg = Math.max(xgSum, 0.6 * games) / games;
    const teamXa = Math.max(xaSum, 0.4 * games) / games;

    let eligible = idx.filter((i) => ctx.availability[i] > 0.05);
    if (!eligible.length) eligible = idx;

    const wGoals = allocate(eligible.map((i) => ctx.xg90[i] * ctx.availability[i]));
    const wAssists = allocate(eligible.map((i) => ctx.xa90[i] * ctx.availability[i]));
    const deltaGoals = teamXg * (attack - 1.0);
    const deltaAssists = teamXa * (attack - 1.0);
    const extraGoals = wGoals.map((w) => deltaGoals * w);
    const extraAssists = wAssists.map((w) => deltaAssists * w);
    const attackPoints = eligible.map((i, j) => ctx.goalPts[i] * extraGoals[j] + ASSIST_POINTS * extraAssists[j]);

    const pCsOdds = eligible.map((i) => Math.exp(-ctx.xgcFdr[i] * defence));
    const csPoints = eligible.map((i, j) => ctx.csPts[i] * (pCsOdds[j] - ctx.pCs[i]) * ctx.availability[i]);
    const concededPoints = eligible.map((i) => -0.5 * ctx.xgcFdr[i] * (defence - 1.0)
      * ctx.availability[i] * (ctx.isDef[i] ? 1 : 0));
    const defencePoints = csPoints.map((v, j) => v + concededPoints[j]);

    eligible.forEach((i, j) => {
      deltaAttack[i] = attackPoints[j];
      deltaDefence[i] = defencePoints[j];
    });

    const perPlayer = eligible.map((i, j) => ({
      player_id: Math.trunc(num(df[i].player_id)),
      name: String(df[i].player_name),
      position: String(ctx.pos[i]),
      cost: num(df[i].now_cost),
      availability: Math.round(ctx.availability[i] * 100) / 100,
      share_goals: Math.round(wGoals[j] * 10000) / 10000,
      share_assists: Math.round(wAssists[j] * 10000) / 10000,
      extra_goals: Math.round(extraGoals[j] * 1000) / 1000,
      extra_assists: Math.round(extraAssists[j] * 1000) / 1000,
      attack_points: Math.round(attackPoints[j] * 1000) / 1000,
      defence_points: Math.round(defencePoints[j] * 1000) / 1000,
      extra_points: Math.round((attackPoints[j] + defencePoints[j]) * 1000) / 1000,
    }));
    perPlayer.sort((a, b) => b.extra_points - a.extra_points);

    clubInfo.push({
      club: String(club),
      odds: value ?? null,
      probability: probability === null ? null : Math.round(probability * 10000) / 10000,
      attack_mult: Math.round(attack * 1000) / 1000,
      defence_mult: Math.round(defence * 1000) / 1000,
      xgc_mult: Math.round(defence * 1000) / 1000,
      team_xg: Math.round(teamXg * 100) / 100,
      team_xa: Math.round(teamXa * 100) / 100,
      delta_goals: Math.round(deltaGoals * 1000) / 1000,
      delta_assists: Math.round(deltaAssists * 1000) / 1000,
      total_extra_points: Math.round((attackPoints.reduce((a, b) => a + b, 0)
        + defencePoints.reduce((a, b) => a + b, 0)) * 100) / 100,
      players: perPlayer,
    });
  }
  clubInfo.sort((a, b) => a.club.localeCompare(b.club));
  return [deltaAttack, deltaDefence, clubInfo];
}

export function oddsReport(rows, settings) {
  const { df, ctx } = baseContext(rows, settings);
  const mode = settings.odds_mode || 'win';
  if (!ctx) {
    return { mode, clubs: [], clubs_total: 0, set_count: 0 };
  }
  const [, , clubs] = oddsEffects(df, ctx, settings);
  return {
    mode,
    clubs,
    clubs_total: clubs.length,
    set_count: clubs.filter((c) => c.odds !== null && c.odds !== undefined).length,
    neutral_odds: Math.round((1 / 0.36) * 100) / 100,
    settings: {
      odds_strength: num(settings.odds_strength, 1.0),
      odds_defence_weight: num(settings.odds_defence_weight, 0.7),
      odds_concentration: num(settings.odds_concentration, 0.65),
      odds_future_weight: num(settings.odds_future_weight, 0.2),
      fdr_strength: num(settings.fdr_strength, 1.0),
      discount: num(settings.discount, 0.9),
    },
  };
}

const safe = (value) => (typeof value === 'number'
  ? (Number.isFinite(value) ? Math.round(value * 10000) / 10000 : 0)
  : value);

function injuryLabel(news, probability) {
  if (!news) return 'готов';
  if (probability >= 0.99) return news;
  if (probability >= 0.6) return `сомнителен (${Math.trunc(probability * 100)}%) · ${news}`;
  return `не сыграет · ${news}`;
}

function tagsFor(p) {
  const tags = [];
  const odds = num(p.odds_points);
  if (odds >= 0.4) tags.push(`ставки +${odds.toFixed(1)}`);
  else if (odds <= -0.4) tags.push(`ставки ${odds.toFixed(1)}`);
  if (num(p.xg90) >= 0.35) tags.push(`xG/90 ${num(p.xg90).toFixed(2)}`);
  if (num(p.xa90) >= 0.18) tags.push(`xA/90 ${num(p.xa90).toFixed(2)}`);
  if (num(p.form) >= 5) tags.push(`форма ${num(p.form).toFixed(1)}`);
  if ((p.position_name === 'GKP' || p.position_name === 'DEF') && num(p.xgc90) <= 1.2) {
    tags.push(`xGC/90 ${num(p.xgc90).toFixed(2)}`);
  }
  if (num(p.bonus90) >= 0.8) tags.push(`бонусы/90 ${num(p.bonus90).toFixed(2)}`);
  if (num(p.dc90) >= 9 && p.position_name === 'DEF') tags.push(`CBIT/90 ${num(p.dc90).toFixed(1)}`);
  if (num(p.availability) >= 0.95 && num(p.minutes) >= 450) tags.push('железный старт');
  if (p.news) tags.push('новости');
  return tags.slice(0, 4);
}

/** One enriched record per player plus meta about the model run. */
export function computeMetrics(rows, settings) {
  const { df, ctx } = baseContext(rows, settings);
  if (!ctx) return [[], { games_played: 1, positional_baseline: {}, odds_clubs: [] }];

  const n = ctx.n;
  const [deltaAttack, deltaDefence, clubInfo] = oddsEffects(df, ctx, settings);
  const oddsDelta = ctx.baseEp.map((_, i) => clip(deltaAttack[i] + deltaDefence[i], -8, 10));
  const parts = { ...ctx.parts, 'Ставки: атака': deltaAttack, 'Ставки: оборона': deltaDefence };

  const ppgColumn = df.map((r) => num(r.points_per_game));
  const seasonPpg = ppgColumn.map((v, i) => (v > 0 ? v : num(df[i].total_points) / ctx.games));
  const formAdj = df.map((r) => clip(num(r.form), 0, 12));

  const positionalBaseline = {};
  const baseline = new Array(n).fill(0);
  const regular = ctx.reliability.map((v) => v >= 0.55);
  for (const pos of unique(ctx.pos)) {
    const mask = ctx.pos.map((value, i) => value === pos && regular[i]);
    const baseValue = mask.some((v) => v)
      ? median(seasonPpg.filter((_, i) => mask[i]))
      : median(seasonPpg) * 0.6;
    positionalBaseline[pos] = Math.round(baseValue * 100) / 100;
    ctx.pos.forEach((value, i) => { if (value === pos) baseline[i] = baseValue; });
  }
  const baselineAdj = baseline.map((v, i) => v * ctx.reliability[i]);

  const transfersIn = df.map((r) => num(r.transfers_in_event));
  const positive = transfersIn.filter((v) => v > 0);
  const medianIn = positive.length ? median(positive) : 1.0;
  const marketSignal = transfersIn.map((v) => clip(
    Math.log1p(Math.max(v, 0)) / Math.log1p(Math.max(medianIn, 1.0)) - 1.0, -1, 1,
  ));
  const marketBonus = marketSignal.map((s) => num(settings.market_weight, 0.15) * s * 0.6);
  const ownership = df.map((r) => num(r.selected_by_percent));
  const differential = ownership.map((o) => num(settings.differential_bias, 0.0)
    * (0.5 - clip(o, 0, 100) / 100.0) * 1.2);
  const rotationRisk = ctx.availability.map((a) => num(settings.rotation_penalty, 0.5) * a * (1 - a) * 3.0);

  const [wm, wf, ws] = normaliseWeights(
    num(settings.w_model, 0.45), num(settings.w_form, 0.35), num(settings.w_season, 0.20),
  );
  const [sm, sf, ss] = normaliseWeights(
    num(settings.s_model, 0.60), num(settings.s_form, 0.15), num(settings.s_season, 0.25),
  );
  const n90 = df.map((r) => num(r.n90));
  const weightNext = n90.map((v) => v / (v + Math.max(num(settings.shrink_next, 2.5), 1e-6)));
  const weightSeason = n90.map((v) => v / (v + Math.max(num(settings.shrink_season, 4.0), 1e-6)));

  const epNext = df.map((_, i) => clip(
    weightNext[i] * (wm * ctx.baseEp[i] + wf * formAdj[i] + ws * seasonPpg[i])
    + (1 - weightNext[i]) * baselineAdj[i]
    + marketBonus[i] + differential[i] - rotationRisk[i] + oddsDelta[i],
    0, 20,
  ));
  const futureWeight = num(settings.odds_future_weight, 0.2);
  const epSeason = df.map((_, i) => clip(
    weightSeason[i] * (sm * ctx.baseEpSeason[i] + sf * formAdj[i] + ss * seasonPpg[i])
    + (1 - weightSeason[i]) * baselineAdj[i]
    + marketBonus[i] * 0.4 + differential[i] * 0.4 - rotationRisk[i] * 0.5
    + oddsDelta[i] * futureWeight,
    0, 20,
  ));
  const epBalanced = epNext.map((v, i) => clip(0.5 * v + 0.5 * epSeason[i], 0, 20));

  const records = df.map((r, i) => {
    const record = {};
    for (const col of MODEL_COLUMNS) record[col] = r[col] ?? 0;
    record.ep_next = epNext[i];
    record.ep_season = epSeason[i];
    record.ep_balanced = epBalanced[i];
    record.ep_model = clip(ctx.baseEp[i] + oddsDelta[i], 0, 20);
    record.value_next = epNext[i] / Math.max(num(r.now_cost), 0.1);
    record.value_season = epSeason[i] / Math.max(num(r.now_cost), 0.1);
    record.availability = ctx.availability[i];
    record.xg90 = ctx.xg90[i];
    record.xa90 = ctx.xa90[i];
    record.xgc90 = ctx.xgc90[i];
    record.saves90 = ctx.saves90[i];
    record.dc90 = ctx.dc90[i];
    record.bonus90 = ctx.bonus90[i];
    record.fdr = ctx.fdr[i];
    record.market_signal = marketSignal[i];
    record.risk = rotationRisk[i];
    record.season_ppg = seasonPpg[i];
    record.odds_points = oddsDelta[i];
    record.odds_attack = deltaAttack[i];
    record.odds_defence = deltaDefence[i];
    return record;
  });

  const result = records.map((rec, i) => {
    const clean = {};
    for (const [key, value] of Object.entries(rec)) clean[key] = safe(value);
    clean.breakdown = {};
    for (const [label, values] of Object.entries(parts)) {
      clean.breakdown[label] = Math.round(values[i] * 100) / 100;
    }
    clean.tags = tagsFor(clean);
    clean.injury = injuryLabel(String(df[i].news || ''), ctx.newsProb[i]);
    return clean;
  });

  const compactClubs = clubInfo.map((c) => ({
    club: c.club,
    odds: c.odds,
    probability: c.probability,
    attack_mult: c.attack_mult,
    defence_mult: c.defence_mult,
    total_extra_points: c.total_extra_points,
  }));

  const meta = {
    games_played: ctx.games,
    positional_baseline: positionalBaseline,
    weights_next: { model: Math.round(wm * 1000) / 1000, form: Math.round(wf * 1000) / 1000, season: Math.round(ws * 1000) / 1000 },
    weights_season: { model: Math.round(sm * 1000) / 1000, form: Math.round(sf * 1000) / 1000, season: Math.round(ss * 1000) / 1000 },
    odds_mode: settings.odds_mode || 'win',
    odds_clubs: compactClubs,
    odds_set_count: clubInfo.filter((c) => c.odds !== null && c.odds !== undefined).length,
    odds_clubs_total: clubInfo.length,
    odds_future_weight: futureWeight,
  };
  return [result, meta];
}

export function effectiveGames(horizon, discount = 0.9) {
  const games = (HORIZONS[horizon] || HORIZONS.balanced).games;
  let total = 0;
  for (let k = 0; k < games; k += 1) total += discount ** k;
  return total;
}

export function epField(horizon) {
  return ({ next: 'ep_next', season: 'ep_season' })[horizon] || 'ep_balanced';
}

export { MODEL_COLUMNS };
