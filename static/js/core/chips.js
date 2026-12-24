/* Chip planner — twin of app/chips.py.
 *
 * FPL gives two sets of chips per season (GW1-19 and GW20-38), so usage is
 * tracked per (chip, half). Readiness is measured on the upcoming gameweek,
 * because betting odds only exist for the next match. */

import { CHIPS, CHIP_CRITERIA, SEASON_HALVES } from './config.js';
import { multiplier } from './odds.js';
import { optimize } from './optimizer.js';

const CHIP_BY_CODE = Object.fromEntries(CHIPS.map((c) => [c.code, c]));

export function currentGameweek(settings, meta) {
  const override = Math.trunc(Number(settings.next_gameweek) || 0);
  if (override >= 1 && override <= 38) return override;
  const played = Math.trunc(Number(meta.games_played) || 0);
  return Math.max(1, Math.min(38, played + 1));
}

export function halfFor(gameweek) {
  return SEASON_HALVES.find((h) => h.from <= gameweek && gameweek <= h.to) ?? SEASON_HALVES[SEASON_HALVES.length - 1];
}

const recordsMap = (rows) => new Map(rows.map((r) => [`${r.chip}|${Math.trunc(r.period)}`, r]));

const key = (chip, period) => `${chip}|${Math.trunc(period)}`;

const fixed = (value, digits) => Number(value).toFixed(digits);

/** Russian plural for «очко/очка/очков» with a formatted number. */
function points(value) {
  const text = fixed(value, 1);
  if (!text.endsWith('.0')) return `${text} очка`;
  const n = Math.round(value);
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${text} очков`;
  if (mod10 === 1) return `${text} очко`;
  if (mod10 >= 2 && mod10 <= 4) return `${text} очка`;
  return `${text} очков`;
}

function rank(value, criteria) {
  const ready = Math.max(Number(criteria.ready), 0.01);
  const readiness = Math.trunc(Math.max(0, Math.min(100, Math.round((value / ready) * 100))));
  let verdict = 'wait';
  if (value >= criteria.ready) verdict = 'use';
  else if (value >= criteria.consider) verdict = 'consider';
  return [verdict, readiness];
}

const round2 = (value) => Math.round(Number(value) * 100) / 100;

function entry(code, opts) {
  const chip = CHIP_BY_CODE[code];
  return {
    code,
    name: chip.name,
    short: chip.short,
    icon: chip.icon,
    desc: chip.desc,
    rule: chip.rule,
    status: opts.status,
    gameweek: opts.gameweek ?? null,
    verdict: opts.verdict,
    readiness: opts.readiness ?? null,
    value: opts.value === null || opts.value === undefined ? null : round2(opts.value),
    value_label: opts.value_label,
    headline: opts.headline,
    reasons: opts.reasons,
    metrics: opts.metrics,
    threshold: CHIP_CRITERIA[code],
    players: opts.players || [],
  };
}

function chipStatus(saved, code, period) {
  const row = saved.get(key(code, period)) || {};
  return {
    status: row.status || 'available',
    gameweek: row.gameweek ?? null,
    note: row.note ?? null,
    updated_at: row.updated_at ?? null,
  };
}

function blocked(code, status, gameweek, reason) {
  return entry(code, {
    status, gameweek, verdict: 'blocked', readiness: null, value: null,
    value_label: '—', headline: reason, reasons: [reason], metrics: [],
  });
}

export async function evaluate(players, settings, squad, missing, validation, records, meta, highs) {
  const gameweek = currentGameweek(settings, meta);
  const half = halfFor(gameweek);
  const period = Math.trunc(half.period);
  const saved = recordsMap(records);
  const warnings = [];
  const squadOk = Boolean(validation?.valid);

  const squadIds = (squad.player_ids || []).map(Number);
  const byId = new Map(players.map((p) => [Number(p.player_id), p]));
  const unavailable = squadIds.filter((id) => byId.has(id) && Number(byId.get(id).availability) < 0.5);

  const runs = {};
  if (squadOk && players.length) {
    const run = async (name, params) => {
      const result = await optimize(players, settings, squad, params, missing, highs);
      if (result.status === 'optimal') runs[name] = result;
    };
    await run('lineup', { mode: 'lineup', horizon: 'next' });
    await run('wildcard_next', { mode: 'wildcard', horizon: 'next' });
    await run('wildcard_balanced', { mode: 'wildcard', horizon: 'balanced' });
    await run('transfers', {
      mode: 'transfers',
      horizon: 'balanced',
      free_transfers: squad.free_transfers ?? 1,
      max_transfers: settings.max_transfers ?? 5,
      bank: squad.bank ?? 0,
    });
  } else if (!players.length) {
    warnings.push('Нет данных игроков — загрузите CSV.');
  } else {
    warnings.push('Сначала заполните полный состав из 15 игроков: оценки чипов строятся от него.');
  }

  const { lineup, wildcard_next: wildcardNext, wildcard_balanced: wildcardBalanced, transfers } = runs;
  const entries = [];

  /* ---------------------------------------------------------- bench boost */
  let state = chipStatus(saved, 'bench_boost', period);
  let criteria = CHIP_CRITERIA.bench_boost;
  if (!lineup) {
    entries.push(blocked('bench_boost', state.status, state.gameweek, 'Нужен полный состав из 15 игроков'));
  } else {
    const bench = lineup.players.filter((c) => c.role === 'bench');
    const benchEp = bench.reduce((acc, c) => acc + Number(c.ep_next), 0);
    const fit = bench.filter((c) => Number(c.availability) >= 0.75);
    const [verdict, readiness] = rank(benchEp, criteria);
    const reasons = [];
    if (benchEp >= criteria.ready) {
      reasons.push(`Скамейка даёт ${points(benchEp)} — выше порога ${fixed(criteria.ready, 0)}. `
        + 'Это лучший момент, чтобы включить Bench Boost.');
    } else if (benchEp >= criteria.consider) {
      reasons.push(`Скамейка даёт ${points(benchEp)} — близко к порогу ${fixed(criteria.ready, 0)}.`);
    } else {
      reasons.push(`Скамейка даёт ${points(benchEp)} против порога ${fixed(criteria.ready, 0)}. `
        + 'Обычно запасные приносят 8–10 очков: играть чип рано.');
    }
    reasons.push(fit.length === bench.length
      ? 'Все 4 запасных с высокой вероятностью играют.'
      : `${bench.length - fit.length} из ${bench.length} запасных могут не выйти на поле.`);
    const boosted = bench.filter((c) => Number(c.availability) >= 0.75 && Number(c.ep_next) > 0);
    if (boosted.length) {
      const best = boosted.reduce((a, b) => (Number(b.ep_next) > Number(a.ep_next) ? b : a));
      reasons.push(`Лучший запасной: ${best.name}.`);
    }
    entries.push(entry('bench_boost', {
      status: state.status, gameweek: state.gameweek, verdict, readiness, value: benchEp,
      value_label: `Скамейка: ${points(benchEp)}`,
      headline: verdict === 'use'
        ? `Играть в GW${gameweek}`
        : `Цель ≥ ${fixed(criteria.ready, 0)} очков — сейчас ${fixed(benchEp, 1)}`,
      reasons,
      metrics: [
        { label: 'Очки скамейки', value: round2(benchEp) },
        { label: 'Готовы играть', value: `${fit.length} из ${bench.length}` },
        { label: 'Основа с капитаном', value: Math.round(Number(lineup.projected_per_gw) * 10) / 10 },
      ],
      players: bench.map((c) => ({
        id: c.player_id, name: c.name, position: c.position, ep: c.ep_next, availability: c.availability,
      })),
    }));
  }

  /* ------------------------------------------------------- triple captain */
  state = chipStatus(saved, 'triple_captain', period);
  criteria = CHIP_CRITERIA.triple_captain;
  if (!lineup) {
    entries.push(blocked('triple_captain', state.status, state.gameweek, 'Нужен полный состав из 15 игроков'));
  } else {
    const starters = lineup.players.filter((c) => c.role === 'starter');
    const ranked = [...starters].sort((a, b) => Number(b.ep_next) - Number(a.ep_next));
    const captain = ranked.find((c) => c.captain) || ranked[0];
    const best = Number(captain.ep_next);
    const second = ranked.length > 1 ? Number(ranked[1].ep_next) : 0.0;
    const [verdict, readiness] = rank(best, criteria);
    const oddsMap = settings.odds || {};
    const [attack, , probability] = multiplier(
      oddsMap[captain.club],
      settings.odds_mode || 'win',
      Number(settings.odds_strength ?? 1.0),
      Number(settings.odds_defence_weight ?? 0.7),
    );
    const reasons = [best >= criteria.consider
      ? `Тройной капитан добавит ещё ${points(best)} сверх обычных двойных.`
      : `Прогноз капитана ${points(best)} — ниже порога ${fixed(criteria.ready, 0)}: чип подождёт.`];
    if (Object.prototype.hasOwnProperty.call(oddsMap, captain.club)) {
      reasons.push(`${captain.club}: коэффициент ${oddsMap[captain.club]} `
        + `(победа ≈ ${fixed(probability * 100, 0)}%), множитель атаки ×${fixed(attack, 2)}.`);
    }
    reasons.push(`Разрыв с вторым лучшим — ${points(best - second)}.`);
    entries.push(entry('triple_captain', {
      status: state.status, gameweek: state.gameweek, verdict, readiness, value: best,
      value_label: `Капитан: ${points(best)}`,
      headline: verdict === 'use'
        ? `Играть на ${captain.name} в GW${gameweek}`
        : `Цель ≥ ${fixed(criteria.ready, 0)} очков — сейчас ${fixed(best, 1)}`,
      reasons,
      metrics: [
        { label: 'Капитан', value: captain.name },
        { label: 'Прогноз', value: round2(best) },
        { label: 'Второй лучший', value: round2(second) },
        {
          label: 'Атака клуба',
          value: Object.prototype.hasOwnProperty.call(oddsMap, captain.club) ? `×${fixed(attack, 2)}` : 'нет кф.',
        },
      ],
      players: ranked.slice(0, 3).map((c) => ({
        id: c.player_id, name: c.name, club: c.club, position: c.position, ep: c.ep_next,
      })),
    }));
  }

  /* ------------------------------------------------------------ free hit */
  state = chipStatus(saved, 'free_hit', period);
  criteria = CHIP_CRITERIA.free_hit;
  if (!(lineup && wildcardNext)) {
    entries.push(blocked('free_hit', state.status, state.gameweek, 'Нужен полный состав из 15 игроков'));
  } else {
    const currentXi = Number(lineup.projected_per_gw);
    const idealXi = Number(wildcardNext.projected_per_gw);
    const gain = idealXi - currentXi;
    const [verdict, readiness] = rank(gain, criteria);
    const reasons = [];
    if (gain >= criteria.ready) {
      reasons.push(`Свободный состав на один тур даёт ${points(idealXi)} против ${fixed(currentXi, 1)} `
        + `у текущего — прирост ${points(gain)}. Free Hit окупается сразу.`);
    } else if (gain >= criteria.consider) {
      reasons.push(`Прирост ${points(gain)} — Free Hit уже близок к выгоде.`);
    } else {
      reasons.push(`Прирост всего ${points(gain)}: текущий состав почти не уступает идеальному. `
        + `Порог для Free Hit — ${fixed(criteria.ready, 0)}.`);
    }
    if (unavailable.length) {
      const names = unavailable.slice(0, 3).map((id) => byId.get(id).player_name).join(', ');
      reasons.push(`Недоступны или под риском: ${unavailable.length} (${names}).`);
    }
    entries.push(entry('free_hit', {
      status: state.status, gameweek: state.gameweek, verdict, readiness, value: gain,
      value_label: `Прирост: ${gain >= 0 ? '+' : ''}${fixed(gain, 1)}`,
      headline: verdict === 'use'
        ? `Играть в GW${gameweek}`
        : `Цель ≥ ${fixed(criteria.ready, 0)} очков прироста — сейчас ${gain >= 0 ? '+' : ''}${fixed(gain, 1)}`,
      reasons,
      metrics: [
        { label: 'Текущая основа', value: Math.round(currentXi * 10) / 10 },
        { label: 'Идеальная основа', value: Math.round(idealXi * 10) / 10 },
        { label: 'Прирост', value: `${gain >= 0 ? '+' : ''}${fixed(gain, 1)}` },
        { label: 'Недоступных', value: unavailable.length },
      ],
      players: wildcardNext.players.filter((c) => c.role === 'starter').slice(0, 6).map((c) => ({
        id: c.player_id, name: c.name, club: c.club, position: c.position, ep: c.ep_next, is_new: c.is_new,
      })),
    }));
  }

  /* ------------------------------------------------------------ wildcard */
  state = chipStatus(saved, 'wildcard', period);
  criteria = CHIP_CRITERIA.wildcard;
  if (!(transfers && wildcardBalanced)) {
    entries.push(blocked('wildcard', state.status, state.gameweek, 'Нужен полный состав из 15 игроков'));
  } else {
    const planPoints = Number(transfers.projected_points);
    const wcPoints = Number(wildcardBalanced.projected_points);
    const gain = wcPoints - planPoints;
    const [verdict, readiness] = rank(gain, criteria);
    const reasons = [];
    if (gain >= criteria.ready) {
      reasons.push(`Wildcard приносит ${points(wcPoints)} против ${fixed(planPoints, 1)} у плана `
        + `с ${transfers.num_transfers} трансферами — прирост ${fixed(gain, 1)} за `
        + `${fixed(transfers.effective_games, 1)} тура.`);
    } else if (gain >= criteria.consider) {
      reasons.push(`Wildcard даёт ${gain >= 0 ? '+' : ''}${fixed(gain, 1)} сверх плана — можно рассмотреть.`);
    } else {
      reasons.push(`Wildcard даёт всего ${gain >= 0 ? '+' : ''}${fixed(gain, 1)} очка сверх обычных трансферов `
        + `(порог ${fixed(criteria.ready, 0)}). Перестраивать состав целиком рано.`);
    }
    if (transfers.hits) {
      reasons.push(`План требует ${transfers.num_transfers} трансферов и ${points(transfers.hit_cost)} штрафа.`);
    }
    if (unavailable.length) {
      reasons.push(`В составе ${unavailable.length} игроков с риском не сыграть.`);
    }
    entries.push(entry('wildcard', {
      status: state.status, gameweek: state.gameweek, verdict, readiness, value: gain,
      value_label: `Прирост: ${gain >= 0 ? '+' : ''}${fixed(gain, 1)}`,
      headline: verdict === 'use'
        ? `Играть в GW${gameweek}`
        : `Цель ≥ ${fixed(criteria.ready, 0)} очков прироста — сейчас ${gain >= 0 ? '+' : ''}${fixed(gain, 1)}`,
      reasons,
      metrics: [
        { label: 'План с трансферами', value: Math.round(planPoints * 10) / 10 },
        { label: 'Wildcard', value: Math.round(wcPoints * 10) / 10 },
        { label: 'Прирост', value: `${gain >= 0 ? '+' : ''}${fixed(gain, 1)}` },
        { label: 'Трансферов / штраф', value: `${transfers.num_transfers} / ${fixed(transfers.hit_cost, 0)}` },
      ],
      players: wildcardBalanced.players.filter((c) => c.role === 'starter').slice(0, 6).map((c) => ({
        id: c.player_id, name: c.name, club: c.club, position: c.position, ep: c.ep_next, is_new: c.is_new,
      })),
    }));
  }

  /* ------------------------------------------------------- decorated state */
  for (const item of entries) {
    if (item.status === 'used') {
      item.verdict = 'used';
      item.headline = item.gameweek ? `Использован в GW${item.gameweek}` : 'Использован';
    } else if (item.status === 'planned') {
      item.headline = item.gameweek ? `Запланирован на GW${item.gameweek}` : 'Запланирован';
      if (item.verdict !== 'blocked') item.verdict = 'planned';
    }
    if (item.status === 'available' && item.verdict !== 'blocked') {
      if (period && half.to < gameweek) {
        item.verdict = 'expired';
        item.headline = 'Половина сезона закончилась — чип сгорел';
      }
    }
  }
  const order = Object.fromEntries(CHIPS.map((c, i) => [c.code, i]));
  entries.sort((a, b) => (order[a.code] ?? 99) - (order[b.code] ?? 99));

  const current = Object.fromEntries(entries.map((e) => [e.code, e]));
  const halves = SEASON_HALVES.map((halfDef) => {
    const chipsState = CHIPS.map((chip) => {
      const row = chipStatus(saved, chip.code, halfDef.period);
      const isCurrent = halfDef.period === period;
      return {
        code: chip.code,
        name: chip.name,
        short: chip.short,
        status: row.status,
        gameweek: row.gameweek,
        active: isCurrent,
        past: halfDef.to < gameweek,
        future: halfDef.from > gameweek,
        readiness: isCurrent ? current[chip.code].readiness : null,
        verdict: isCurrent ? current[chip.code].verdict : row.status,
        headline: isCurrent ? current[chip.code].headline : null,
      };
    });
    return {
      ...halfDef,
      is_current: halfDef.period === period,
      past: halfDef.to < gameweek,
      future: halfDef.from > gameweek,
      chips: chipsState,
    };
  });

  const available = entries.filter((e) => e.status === 'available');
  const usedCount = entries.filter((e) => e.status === 'used').length;
  const seasonUsed = records.filter((r) => r.status === 'used').length;

  const plan = available
    .filter((e) => ['use', 'consider'].includes(e.verdict))
    .map((e) => ({
      gameweek,
      chip: e.code,
      name: e.name,
      short: e.short,
      readiness: e.readiness,
      value_label: e.value_label,
      headline: e.headline,
      confidence: e.verdict === 'use' ? 'high' : 'medium',
    }));
  plan.sort((a, b) => ((a.confidence === 'high' ? 0 : 1) - (b.confidence === 'high' ? 0 : 1))
    || ((b.readiness || 0) - (a.readiness || 0)));
  const watch = available.filter((e) => e.verdict === 'wait');

  return {
    gameweek,
    period,
    period_label: half.label,
    period_from: half.from,
    period_to: half.to,
    chips: entries,
    halves,
    plan,
    next_action: plan[0] || null,
    watch: watch.map((e) => ({ code: e.code, name: e.name, headline: e.headline })),
    summary: {
      available: available.length,
      used: usedCount,
      planned: entries.filter((e) => e.status === 'planned').length,
      total: CHIPS.length,
      season_used: seasonUsed,
      season_total: CHIPS.length * SEASON_HALVES.length,
      period,
      period_label: half.label,
    },
    squad_unavailable: unavailable.length,
    warnings,
    criteria: CHIP_CRITERIA,
  };
}

/** Cheap chip summary for the dashboard (no optimisation runs). */
export function summaryOnly(records, settings, meta) {
  const gameweek = currentGameweek(settings, meta);
  const half = halfFor(gameweek);
  const period = Math.trunc(half.period);
  const saved = recordsMap(records);
  const state = (chip, per) => (saved.get(key(chip, per)) || {}).status || 'available';
  const available = CHIPS.filter((c) => state(c.code, period) === 'available').map((c) => c.code);
  const used = CHIPS.filter((c) => state(c.code, period) === 'used').map((c) => c.code);
  const planned = CHIPS.filter((c) => state(c.code, period) === 'planned').map((c) => c.code);
  return {
    gameweek,
    period,
    period_label: half.label,
    period_to: half.to,
    available,
    used,
    planned,
    available_count: available.length,
    total: CHIPS.length,
    season_used: records.filter((r) => r.status === 'used').length,
    season_total: CHIPS.length * SEASON_HALVES.length,
    chips: CHIPS.map((c) => ({
      code: c.code,
      name: c.name,
      short: c.short,
      status: state(c.code, period),
      gameweek: (saved.get(key(c.code, period)) || {}).gameweek ?? null,
    })),
  };
}
