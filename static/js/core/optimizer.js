/* Exact squad optimisation in the browser — twin of app/optimizer.py.
 *
 * The same MILP is handed to HiGHS compiled to WebAssembly, so the browser
 * produces the same solutions as the Python server: y = in squad, x = starting
 * XI, c = captain, t = paid transfers. */

import {
  HORIZONS, MAX_PER_CLUB, POSITION_ORDER, SQUAD_QUOTA, SQUAD_SIZE,
  STARTER_MAX, STARTER_MIN, STARTERS,
} from './config.js';
import { effectiveGames, epField } from './model.js';
import { num, round } from './math.js';

/** FPL sell price in millions (half of the profit is kept, rounded down). */
export function sellingPrice(cost, purchase) {
  const c = Math.round(num(cost) * 10);
  const p = Math.round(num(purchase ?? cost) * 10);
  if (c <= p) return c / 10.0;
  return (p + Math.floor((c - p) / 2)) / 10.0;
}

export function validateSquad(squad, players, settings) {
  const byId = new Map(players.map((p) => [Number(p.player_id), p]));
  const ids = (squad.player_ids || []).map(Number);
  const found = ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
  const missing = ids.filter((id) => !byId.has(id));
  const counts = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
  const clubs = {};
  for (const p of found) {
    counts[p.position_name] = (counts[p.position_name] || 0) + 1;
    clubs[p.club_name] = (clubs[p.club_name] || 0) + 1;
  }
  const limit = Math.trunc(num(settings.max_per_club, MAX_PER_CLUB));
  const cost = round(found.reduce((acc, p) => acc + num(p.now_cost), 0), 1);
  const bank = num(squad.bank, 0);
  const errors = [];
  const warnings = [];

  if (ids.length !== SQUAD_SIZE) errors.push(`В составе ${ids.length} из ${SQUAD_SIZE} игроков.`);
  for (const pos of POSITION_ORDER) {
    if ((counts[pos] || 0) !== SQUAD_QUOTA[pos]) {
      errors.push(`${pos}: ${counts[pos] || 0} из ${SQUAD_QUOTA[pos]} игроков.`);
    }
  }
  for (const [club, count] of Object.entries(clubs)) {
    if (count > limit) errors.push(`Клуб ${club}: ${count} игроков (лимит ${limit}).`);
  }
  if (missing.length) errors.push(`${missing.length} игрок(ов) состава отсутствуют в текущей загрузке CSV.`);
  const captain = squad.captain_id;
  if (captain && !ids.includes(Number(captain))) warnings.push('Капитан не входит в состав.');

  return {
    valid: !errors.length && ids.length === SQUAD_SIZE,
    errors,
    warnings,
    counts: Object.fromEntries(POSITION_ORDER.map((pos) => [pos, counts[pos] || 0])),
    quota: SQUAD_QUOTA,
    clubs,
    cost,
    bank,
    team_value: round(cost + bank, 1),
    missing,
    size: ids.length,
  };
}

/** Build the sparse MILP (CSR) described in the Python docstring. */
function buildProblem(opts) {
  const {
    score, positions, clubs, costsT, currentIdx, sellT, bankT, params,
    settings, lockedIdx, bannedIdx, mode,
  } = opts;
  const n = score.length;
  const nvars = 3 * n + 1;
  const tIndex = 3 * n;
  const benchWeight = num(params.bench_weight);
  const hitCost = num(params.hit_cost);

  // Objective: maximise bench + starters + doubled captain, minus hits.
  const colCost = new Array(nvars).fill(0);
  for (let i = 0; i < n; i += 1) {
    colCost[i] = benchWeight * score[i];
    colCost[n + i] = (1 - benchWeight) * score[i];
    colCost[2 * n + i] = score[i];
  }
  colCost[tIndex] = -hitCost;

  const colLower = new Array(nvars).fill(0);
  const colUpper = new Array(nvars).fill(1);
  colUpper[tIndex] = SQUAD_SIZE;
  const integrality = new Array(nvars).fill(1);
  integrality[tIndex] = 0;

  const currentSet = new Set(currentIdx);
  if (mode === 'lineup') {
    for (let i = 0; i < n; i += 1) colUpper[i] = 0;
    for (const i of currentIdx) {
      colUpper[i] = 1;
      colLower[i] = 1;
    }
  } else {
    for (const i of lockedIdx) {
      colUpper[i] = 1;
      colLower[i] = 1;
    }
    for (const i of bannedIdx) colUpper[i] = 0;
  }

  const rowLower = [];
  const rowUpper = [];
  const rowStarts = [0];
  const colIndices = [];
  const values = [];

  const add = (coeffs, low, high) => {
    for (const [col, value] of coeffs) {
      if (!value) continue;
      colIndices.push(col);
      values.push(value);
    }
    rowStarts.push(colIndices.length);
    rowLower.push(low);
    rowUpper.push(high);
  };

  add(Array.from({ length: n }, (_, i) => [i, 1]), SQUAD_SIZE, SQUAD_SIZE);
  for (const [pos, quota] of Object.entries(SQUAD_QUOTA)) {
    const idx = positions.map((p, i) => (p === pos ? i : -1)).filter((i) => i >= 0);
    add(idx.map((i) => [i, 1]), quota, quota);
  }
  add(Array.from({ length: n }, (_, i) => [n + i, 1]), STARTERS, STARTERS);
  for (const pos of POSITION_ORDER) {
    const idx = positions.map((p, i) => (p === pos ? i : -1)).filter((i) => i >= 0);
    add(idx.map((i) => [n + i, 1]), STARTER_MIN[pos], STARTER_MAX[pos]);
  }
  add(Array.from({ length: n }, (_, i) => [2 * n + i, 1]), 1, 1);

  for (let i = 0; i < n; i += 1) {
    add([[n + i, 1], [i, -1]], -Infinity, 0);
    add([[2 * n + i, 1], [n + i, -1]], -Infinity, 0);
  }

  const limit = Math.trunc(num(settings.max_per_club, MAX_PER_CLUB));
  for (const club of [...new Set(clubs)]) {
    const idx = clubs.map((c, i) => (c === club ? i : -1)).filter((i) => i >= 0);
    add(idx.map((i) => [i, 1]), -Infinity, limit);
  }

  if (mode !== 'lineup') {
    const budgetCoeffs = [];
    for (let i = 0; i < n; i += 1) {
      budgetCoeffs.push([i, currentSet.has(i) ? sellT[i] : costsT[i]]);
    }
    const budget = bankT + sellT.reduce((a, b) => a + b, 0);
    add(budgetCoeffs, -Infinity, budget);
    if (params.max_transfers !== null && params.max_transfers !== undefined) {
      const incoming = [];
      for (let i = 0; i < n; i += 1) if (!currentSet.has(i)) incoming.push([i, 1]);
      add(incoming, -Infinity, Math.trunc(num(params.max_transfers)));
    }
  } else {
    colLower[tIndex] = 0;
    colUpper[tIndex] = 0;
  }

  if (mode === 'transfers') {
    const hitRow = [[tIndex, 1]];
    for (const i of currentIdx) hitRow.push([i, 1]);
    add(hitRow, SQUAD_SIZE - Math.trunc(num(params.free_transfers)), Infinity);
  } else if (mode !== 'lineup') {
    colLower[tIndex] = 0;
    colUpper[tIndex] = 0;
  }

  return {
    numCols: nvars,
    numRows: rowLower.length,
    colCost,
    colLower,
    colUpper,
    rowLower,
    rowUpper,
    matrix: {
      format: 'csr',
      numRows: rowLower.length,
      numCols: nvars,
      starts: rowStarts,
      indices: colIndices,
      values,
    },
    integrality,
  };
}

let cachedHighs = null;

/** Load (once) and reuse the WebAssembly HiGHS solver. */
export async function loadSolver(loader) {
  if (cachedHighs) return cachedHighs;
  const load = loader || (await import('../../vendor/highs/highs.mjs')).default;
  cachedHighs = await load();
  return cachedHighs;
}

const OPTIMAL = 7;

function solveProblem(highs, problem, timeLimit = 25) {
  const data = { ...problem, sense: highs.constants.objectiveSense.maximize };
  const model = highs.createModel(data);
  try {
    model.options.set({ output_flag: false, mip_rel_gap: 1e-7, time_limit: timeLimit });
    model.run();
    const status = model.getModelStatus();
    if (status !== OPTIMAL) {
      return { status: 'infeasible', message: `HiGHS status ${status}`, values: null };
    }
    const solution = model.getSolution();
    return { status: 'optimal', message: 'Optimal', values: Array.from(solution.colValue) };
  } finally {
    model.dispose();
  }
}

function objectiveValue(values, score, benchWeight, hitCost) {
  const n = score.length;
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    const y = values[i];
    const x = values[n + i];
    const cap = values[2 * n + i];
    total += score[i] * x + benchWeight * score[i] * (y - x) + score[i] * cap;
  }
  return total - hitCost * values[3 * n];
}

const formation = (counts) => `${counts.DEF || 0}-${counts.MID || 0}-${counts.FWD || 0}`;

function playerCard(p, score, role, isNew, captain, vice) {
  return {
    player_id: Math.trunc(num(p.player_id)),
    name: p.player_name,
    club: p.club_name,
    position: p.position_name,
    cost: num(p.now_cost),
    ep_next: round(num(p.ep_next), 2),
    ep_season: round(num(p.ep_season), 2),
    ep_balanced: round(num(p.ep_balanced), 2),
    ep: round(score, 2),
    form: num(p.form),
    availability: round(num(p.availability), 2),
    selected_by_percent: num(p.selected_by_percent),
    news: p.news || '',
    tags: p.tags || [],
    role,
    is_new: isNew,
    captain,
    vice,
  };
}

export async function optimize(players, settings, squad, params, missingSquad, highs) {
  const missing = missingSquad || [];
  const solver = highs || await loadSolver();
  const notes = [];
  let horizon = params.horizon || settings.horizon || 'balanced';
  if (!HORIZONS[horizon]) horizon = 'balanced';
  let mode = params.mode || 'transfers';

  const squadIds = (squad.player_ids || []).map(Number);
  const byId = new Map(players.map((p) => [Number(p.player_id), p]));
  const currentInData = squadIds.filter((id) => byId.has(id));
  const squadComplete = squadIds.length === SQUAD_SIZE && squadIds.length === currentInData.length;
  if (!squadComplete && mode !== 'wildcard') {
    notes.push('Состав неполный или содержит игроков, которых нет в загрузке — '
      + 'показан оптимальный набор с нуля (режим Wildcard).');
    mode = 'wildcard';
  }
  if (mode === 'lineup' && !squadComplete) {
    notes.push('Для расчёта стартового состава нужен полный состав из 15 игроков.');
    mode = 'wildcard';
  }

  const epCol = epField(horizon);
  const games = effectiveGames(horizon, num(settings.discount, 0.9));
  const score = players.map((p) => num(p[epCol]) * games);
  const positions = players.map((p) => p.position_name);
  const clubs = players.map((p) => p.club_name);
  const costsT = players.map((p) => Math.round(num(p.now_cost) * 10));
  const indexOf = new Map(players.map((p, i) => [Number(p.player_id), i]));

  let currentIdx = currentInData.map((id) => indexOf.get(id));
  const purchase = squad.purchase_prices || {};
  let sellT = new Array(players.length).fill(0);
  for (const i of currentIdx) {
    const pid = Math.trunc(num(players[i].player_id));
    sellT[i] = Math.round(sellingPrice(num(players[i].now_cost), purchase[String(pid)]) * 10);
  }
  let forcedSaleTotal = 0;
  for (const item of missing) {
    forcedSaleTotal += Math.round(
      sellingPrice(num(item.cost, 4.0), purchase[String(item.player_id)]) * 10,
    );
  }

  const bank = num(params.bank ?? squad.bank ?? settings.bank ?? 0);
  let bankT = Math.round(bank * 10) + forcedSaleTotal;
  const freeTransfers = Math.max(0, Math.min(5, Math.trunc(num(params.free_transfers ?? squad.free_transfers ?? 1))));
  const maxTransfers = Math.max(0, Math.min(SQUAD_SIZE, Math.trunc(num(params.max_transfers ?? settings.max_transfers ?? 5))));
  const locked = (params.locked || settings.locked || []).map(Number);
  const banned = (params.banned || settings.banned || []).map(Number);
  let lockedIdx = locked.filter((id) => indexOf.has(id)).map((id) => indexOf.get(id));
  const bannedIdx = banned.filter((id) => indexOf.has(id)).map((id) => indexOf.get(id));
  const currentSetIds = new Set(currentIdx);
  lockedIdx = lockedIdx.filter((i) => currentSetIds.has(i));

  const solverParams = {
    bench_weight: num(params.bench_weight ?? settings.bench_weight ?? 0.06),
    hit_cost: num(params.hit_cost ?? settings.hit_cost ?? 4.0),
    free_transfers: freeTransfers,
    max_transfers: mode === 'transfers' ? maxTransfers : null,
  };

  if (mode === 'wildcard' && !currentInData.length) {
    bankT = Math.round(num(settings.wildcard_budget, 100.0) * 10);
    sellT = new Array(players.length).fill(0);
    currentIdx = [];
  }

  const baseOpts = {
    score, positions, clubs, costsT, currentIdx, sellT, bankT,
    params: solverParams, settings, lockedIdx, bannedIdx, mode,
  };

  const solution = solveProblem(solver, buildProblem(baseOpts));
  if (solution.status !== 'optimal') {
    return {
      status: 'infeasible',
      message: 'Не удалось собрать корректный состав. Проверьте бюджет, лимит клубов и заблокированных игроков.',
      details: solution.message,
      notes,
    };
  }

  const value = solution.values;
  const n = players.length;
  const y = value.slice(0, n).map((v) => v > 0.5);
  const x = value.slice(n, 2 * n).map((v) => v > 0.5);
  const cap = value.slice(2 * n, 3 * n).map((v) => v > 0.5);
  const hits = Math.round(value[3 * n]);
  const selected = y.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  const starters = x.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  const captainIdx = cap.some(Boolean)
    ? cap.indexOf(true)
    : starters.reduce((best, i) => (score[i] > score[best] ? i : best), starters[0]);

  let baseline = null;
  if (squadComplete && mode !== 'lineup') {
    const baseParams = { ...solverParams, max_transfers: 0 };
    const baselineSol = solveProblem(solver, buildProblem({
      ...baseOpts, params: baseParams, lockedIdx: [], mode: 'transfers',
    }));
    if (baselineSol.status === 'optimal') {
      baseline = objectiveValue(baselineSol.values, score, solverParams.bench_weight, solverParams.hit_cost);
    }
  }
  if (baseline === null) {
    const fallbackSol = solveProblem(solver, buildProblem({
      ...baseOpts, mode: squadComplete ? 'lineup' : mode,
    }));
    if (fallbackSol.status === 'optimal') {
      baseline = objectiveValue(fallbackSol.values, score, solverParams.bench_weight, solverParams.hit_cost);
    }
  }

  const projected = objectiveValue(value, score, solverParams.bench_weight, solverParams.hit_cost);
  const currentSet = new Set(currentInData);
  const rankedStarters = [...starters].sort((a, b) => score[b] - score[a]);
  const viceIdx = rankedStarters.find((i) => i !== captainIdx) ?? null;

  const cards = selected.map((i) => {
    const pid = Math.trunc(num(players[i].player_id));
    return playerCard(
      players[i], score[i],
      x[i] ? 'starter' : 'bench',
      !currentSet.has(pid),
      i === captainIdx,
      i === viceIdx,
    );
  });
  cards.sort((a, b) => {
    const roleA = a.role === 'starter' ? 0 : 1;
    const roleB = b.role === 'starter' ? 0 : 1;
    if (roleA !== roleB) return roleA - roleB;
    if (a.role === 'starter') {
      const posDiff = POSITION_ORDER.indexOf(a.position) - POSITION_ORDER.indexOf(b.position);
      return posDiff !== 0 ? posDiff : b.ep - a.ep;
    }
    return POSITION_ORDER.indexOf(a.position) - POSITION_ORDER.indexOf(b.position);
  });

  const outsIdx = currentIdx.filter((i) => !y[i]);
  const insIdx = selected.filter((i) => !currentSet.has(Math.trunc(num(players[i].player_id))));
  const transfers = matchTransfers(outsIdx, insIdx, players, score, solverParams.bench_weight);

  const starterCounts = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
  for (const i of starters) starterCounts[positions[i]] += 1;
  const squadCost = round(selected.reduce((acc, i) => acc + num(players[i].now_cost), 0), 1);
  const soldValue = round(outsIdx.reduce((acc, i) => acc + sellT[i], 0) / 10.0 + forcedSaleTotal / 10.0, 1);
  const spent = round(insIdx.reduce((acc, i) => acc + num(players[i].now_cost), 0), 1);
  const noSquad = !currentInData.length;
  const budgetSource = noSquad ? num(settings.wildcard_budget, 100.0) : bank;
  const budgetLeft = round(budgetSource + soldValue - spent, 2);

  return {
    status: 'optimal',
    mode,
    horizon,
    horizon_label: HORIZONS[horizon].label,
    effective_games: round(games, 3),
    ep_field: epCol,
    players: cards,
    formation: formation(starterCounts),
    captain_id: Math.trunc(num(players[captainIdx].player_id)),
    vice_id: viceIdx === null ? null : Math.trunc(num(players[viceIdx].player_id)),
    transfers,
    num_transfers: insIdx.length,
    free_transfers: freeTransfers,
    hits,
    hit_cost: round(hits * solverParams.hit_cost, 1),
    projected_points: round(projected, 2),
    projected_per_gw: round(projected / games, 2),
    baseline_points: baseline === null ? null : round(baseline, 2),
    gain: baseline === null ? null : round(projected - baseline, 2),
    squad_cost: squadCost,
    budget_left: budgetLeft,
    budget_source: budgetSource,
    bank: budgetSource,
    sold_value: soldValue,
    spent,
    bench_weight: solverParams.bench_weight,
    notes,
    solver_message: solution.message,
  };
}

const transferIn = (p, score) => ({
  player_id: Math.trunc(num(p.player_id)),
  name: p.player_name,
  club: p.club_name,
  cost: num(p.now_cost),
  ep: round(score, 2),
  tags: p.tags || [],
  form: num(p.form),
  xg90: round(num(p.xg90), 2),
  xa90: round(num(p.xa90), 2),
  availability: round(num(p.availability), 2),
});

function matchTransfers(outs, ins, players, score, benchWeight) {
  const byPosOut = new Map();
  const byPosIn = new Map();
  for (const i of outs) {
    const pos = players[i].position_name;
    if (!byPosOut.has(pos)) byPosOut.set(pos, []);
    byPosOut.get(pos).push(i);
  }
  for (const i of ins) {
    const pos = players[i].position_name;
    if (!byPosIn.has(pos)) byPosIn.set(pos, []);
    byPosIn.get(pos).push(i);
  }
  const pairs = [];
  for (const pos of POSITION_ORDER) {
    const outIdx = (byPosOut.get(pos) || []).sort((a, b) => num(players[b].now_cost) - num(players[a].now_cost));
    const inIdx = (byPosIn.get(pos) || []).sort((a, b) => num(players[b].now_cost) - num(players[a].now_cost));
    const size = Math.min(outIdx.length, inIdx.length);
    for (let k = 0; k < size; k += 1) {
      const outI = outIdx[k];
      const inI = inIdx[k];
      pairs.push({
        position: pos,
        out: {
          player_id: Math.trunc(num(players[outI].player_id)),
          name: players[outI].player_name,
          club: players[outI].club_name,
          cost: num(players[outI].now_cost),
          ep: round(score[outI], 2),
          news: players[outI].news || '',
        },
        in: transferIn(players[inI], score[inI]),
        gain: round(score[inI] - score[outI], 2),
        cost_delta: round(num(players[inI].now_cost) - num(players[outI].now_cost), 1),
      });
    }
  }
  const matched = new Set(pairs.map((p) => p.in.player_id));
  for (const i of ins) {
    const pid = Math.trunc(num(players[i].player_id));
    if (matched.has(pid)) continue;
    pairs.push({
      position: players[i].position_name,
      out: null,
      in: transferIn(players[i], score[i]),
      gain: round(score[i], 2),
      cost_delta: round(num(players[i].now_cost), 1),
    });
  }
  pairs.sort((a, b) => b.gain - a.gain);
  return pairs;
}

/** A plausible-but-imperfect example squad: best past points, not our forecast. */
export async function buildDemoSquad(players, settings, games = 1, highs) {
  const retrospective = players.map((p) => {
    const past = num(p.total_points) / Math.max(1, games);
    return { ...p, ep_next: past, ep_season: past, ep_balanced: past };
  });
  return optimize(
    retrospective, settings, { player_ids: [] },
    { mode: 'wildcard', horizon: 'next' }, [], highs,
  );
}
