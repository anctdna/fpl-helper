/* FPL Helper — single page application logic. */
(function () {
  'use strict';
  const E = UI.esc, N = UI.num, M = UI.money, S = UI.signed;

  const PAGE_META = {
    dashboard: ['Обзор', 'Ваш состав и прогноз на ближайшие туры'],
    recommend: ['Рекомендации', 'Оптимальные трансферы и стартовый состав'],
    players: ['Игроки', 'Вся статистика и прогноз ожидаемых очков'],
    squad: ['Мой состав', 'Отметьте 15 игроков вашей команды'],
    chips: ['Чипы', 'Когда играть Wildcard, Free Hit, Bench Boost и Triple Captain'],
    odds: ['Коэффициенты', 'Ставки на следующий матч, автоматически распределённые по игрокам'],
    data: ['Данные', 'Еженедельная загрузка CSV и история изменений'],
    profiles: ['Профили', 'Несколько команд, переключение и резервные копии'],
    settings: ['Модель и правила', 'Настройте прогноз под свою стратегию'],
  };

  const state = {
    page: 'dashboard',
    data: null,
    players: [],
    byId: {},
    settings: {},
    squad: {},
    validation: {},
    snapshots: [],
    clubs: [],
    modelMeta: {},
    diff: null,
    missing: [],
    result: null,
    lineup: null,
    quick: null,
    compare: null,
    uploadResult: null,
    profiles: [],
    activeProfile: {},
    chips: null,
    chipPeriod: null,
    chipBusy: false,
    odds: null,
    oddsDraft: '',
    oddsExpand: null,
    oddsErrors: [],
    oddsMode: 'win',
    opt: { mode: 'transfers', horizon: 'balanced' },
    filters: { search: '', position: '', club: '', sort: 'ep_balanced', dir: -1,
      epField: 'ep_balanced', minMinutes: 0, onlyFit: false, page: 1, perPage: 25 },
    busy: false,
  };

  // ------------------------------------------------------------------ bootstrap
  async function loadBootstrap(showLoader = false) {
    if (showLoader) document.getElementById('content').style.opacity = '.45';
    try {
      state.data = await api.bootstrap();
      const d = state.data;
      state.players = d.players || [];
      state.byId = Object.fromEntries(state.players.map(p => [Number(p.player_id), p]));
      state.settings = d.settings || {};
      state.squad = d.squad || {};
      state.validation = d.squad_validation || {};
      state.snapshots = d.snapshots || [];
      state.clubs = d.clubs || [];
      state.modelMeta = d.model_meta || {};
      state.diff = d.diff || null;
      state.missing = d.missing_squad_players || [];
      state.profiles = d.profiles || [];
      state.activeProfile = d.active_profile || {};
      state.oddsMode = (d.odds_info || {}).mode || state.settings.odds_mode || 'win';
      if (!state.opt.horizon) state.opt.horizon = state.settings.horizon || 'balanced';
      updateChrome();
      render();
    } catch (err) {
      UI.toast(err.message, 'err');
      document.getElementById('content').innerHTML = `<div class="card"><div class="empty-state">Не удалось загрузить данные: ${E(err.message)}</div></div>`;
    } finally {
      document.getElementById('content').style.opacity = '1';
    }
  }

  function updateChrome() {
    const snap = state.data && state.data.snapshot;
    const label = snap ? `${(snap.extracted_at || snap.uploaded_at || '').slice(0, 10)} · ${snap.player_count} игроков` : 'Нет данных';
    document.getElementById('dataset-label').textContent = label;
    document.getElementById('side-players').textContent = state.players.length || '—';
    document.getElementById('side-games').textContent = state.modelMeta.games_played || '—';
    const hasTransfers = !!(state.quick && state.quick.num_transfers > 0);
    const dot = document.getElementById('nav-dot');
    dot.classList.toggle('show', hasTransfers);
    const bottomDot = document.getElementById('bottom-dot');
    if (bottomDot) bottomDot.classList.toggle('show', hasTransfers);
    const profile = state.activeProfile || {};
    const profileLabel = document.getElementById('profile-label');
    const profileInitial = document.getElementById('profile-initial');
    if (profileLabel) profileLabel.textContent = profile.name || 'Профиль';
    if (profileInitial) profileInitial.textContent = initial(profile.name);
    const profilesBadge = document.getElementById('profiles-nav-badge');
    if (profilesBadge) {
      profilesBadge.textContent = String((state.profiles || []).length);
      profilesBadge.classList.toggle('hidden', (state.profiles || []).length < 2);
    }
    const chipsInfo = (state.data && state.data.chips_info) || {};
    const chipsBadge = document.getElementById('chips-nav-badge');
    if (chipsBadge) {
      chipsBadge.textContent = `${chipsInfo.available_count || 0}`;
      chipsBadge.classList.toggle('hidden', !chipsInfo.available_count);
    }
    const info = (state.data && state.data.odds_info) || {};
    const badge = document.getElementById('odds-nav-badge');
    if (badge) {
      badge.textContent = `${info.set_count || 0}/${info.clubs_total || 0}`;
      badge.classList.toggle('hidden', !info.set_count);
    }
    // Badge on the mobile "Меню" tab: reminder that chips are still available
    // inside the drawer section.
    const menuBadge = document.getElementById('bottom-menu-badge');
    if (menuBadge) {
      menuBadge.textContent = String(chipsInfo.available_count || '');
      menuBadge.classList.toggle('hidden', !chipsInfo.available_count);
    }
  }

  function setDrawer(open) {
    const sidebar = document.getElementById('sidebar');
    const scrim = document.getElementById('sidebar-scrim');
    if (!sidebar) return;
    sidebar.classList.toggle('open', open);
    document.body.classList.toggle('drawer-open', open);
    if (scrim) scrim.classList.toggle('show', open);
    const toggle = document.getElementById('menu-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', String(open));
    const bottomMenu = document.getElementById('bottom-menu');
    if (bottomMenu) bottomMenu.setAttribute('aria-expanded', String(open));
    if (open) {
      const active = sidebar.querySelector('.nav-item.active');
      if (active && sidebar.scrollHeight > sidebar.clientHeight) active.scrollIntoView({ block: 'center' });
    }
  }

  function navigate(page) {
    if (!PAGE_META[page]) return;
    state.page = page;
    document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.page === page));
    document.querySelectorAll('.bottom-item[data-page]').forEach(b => {
      const on = b.dataset.page === page;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === `page-${page}`));
    document.getElementById('page-title').textContent = PAGE_META[page][0];
    document.getElementById('page-subtitle').textContent = PAGE_META[page][1];
    document.title = `${PAGE_META[page][0]} — FPL Helper`;
    setDrawer(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const content = document.getElementById('content');
    if (content) content.scrollTop = 0;
    render();
    if (page === 'recommend' && !state.result && !state.busy) runOptimize();
    if (page === 'dashboard' && !state.lineup && !state.busy) computeDashboard();
    if (page === 'odds') loadOdds();
    if (page === 'chips' && !state.chips) loadChips();
    if (page === 'profiles') refreshProfiles();
    syncHash(page);
  }

  function syncHash(page) {
    try {
      const url = page === 'dashboard' ? location.pathname : `?page=${encodeURIComponent(page)}`;
      history.replaceState(null, '', url);
    } catch (_) { /* ignore */ }
  }

  function pageFromURL() {
    const params = new URLSearchParams(location.search);
    const page = params.get('page');
    return PAGE_META[page] ? page : 'dashboard';
  }

  function render() {
    const root = document.getElementById(`page-${state.page}`);
    if (!root) return;
    const renders = {
      dashboard: renderDashboard, recommend: renderRecommend, players: renderPlayers,
      squad: renderSquad, chips: renderChips, odds: renderOdds, data: renderData,
      profiles: renderProfiles, settings: renderSettings,
    };
    root.innerHTML = renders[state.page]();
    UI.hydrateIcons(root);
  }

  // ---------------------------------------------------------------- computations
  async function computeDashboard() {
    if (!state.players.length) return;
    try {
      const [lineup, quick, chips] = await Promise.all([
        api.optimize({ mode: state.validation.valid ? 'lineup' : 'wildcard', horizon: 'next' }),
        api.optimize({ mode: 'transfers', horizon: 'balanced' }),
        api.chips().catch(() => null),
      ]);
      state.lineup = lineup.status === 'optimal' ? lineup : null;
      state.quick = quick.status === 'optimal' ? quick : null;
      if (chips) state.chips = chips;
      updateChrome();
      if (state.page === 'dashboard') render();
    } catch (err) { console.warn('dashboard compute', err); }
  }

  async function runOptimize(extra = {}) {
    if (state.busy) return;
    state.busy = true;
    const btn = document.getElementById('run-optimize');
    if (btn) { btn.disabled = true; btn.innerHTML = `${UI.icon('refresh', 15)} Считаем…`; }
    try {
      const params = {
        mode: state.opt.mode,
        horizon: state.opt.horizon,
        free_transfers: Number(elValue('opt-ft', state.squad.free_transfers ?? 1)),
        max_transfers: Number(elValue('opt-max', state.settings.max_transfers ?? 5)),
        bank: Number(elValue('opt-bank', state.squad.bank ?? 0)),
        ...extra,
      };
      state.result = await api.optimize(params);
      state.opt.mode = params.mode;
      state.opt.horizon = params.horizon;
    } catch (err) { UI.toast(err.message, 'err'); }
    finally {
      state.busy = false;
      render();
      UI.hydrateIcons();
    }
  }

  function elValue(id, fallback) {
    const el = document.getElementById(id);
    return el && el.value !== '' ? el.value : fallback;
  }

  // ------------------------------------------------------------------ dashboard
  function renderDashboard() {
    if (!state.players.length) return noDataCard();
    const demo = state.squad.is_demo;
    const lineup = state.lineup;
    const quick = state.quick;
    const proj = lineup ? lineup.projected_per_gw : 0;
    const gain = quick ? quick.gain : null;
    const kpis = `
      <div class="grid grid-4">
        ${kpi('Прогноз на ближайший тур', `${N(proj, 1)}`, 'очков стартового состава с капитаном', 'green')}
        ${kpi('Стоимость состава', `${M(state.validation.team_value || 0)}`, `игроки ${M(state.validation.cost || 0)} + банк`, '')}
        ${kpi('Свободные трансферы', String(state.squad.free_transfers ?? 1), `штраф ${N(state.settings.hit_cost, 0)} за каждый сверх`, 'cyan')}
        ${kpi('Потенциал рекомендаций', gain === null ? '—' : S(gain, 1), quick ? `за ${N(quick.effective_games, 1)} приведённых тура` : '', 'amber')}
      </div>`;

    const recs = quick && quick.transfers && quick.transfers.length
      ? quick.transfers.slice(0, 4).map((t, i) => `
        <div class="list-item">
          <div class="rank">${i + 1}</div>
          <div class="grow" style="min-width:0">
            <div class="li-name">${E(t.out ? t.out.name : '—')} <span class="muted">→</span> ${E(t.in.name)}</div>
            <div class="li-sub">${E(t.in.club)} · ${M(t.in.cost)} · прогноз ${N(t.in.ep, 1)}</div>
          </div>
          <div class="li-value ${UI.cls(t.gain)}">${S(t.gain, 1)}</div>
        </div>`).join('')
      : '<div class="empty-state">Трансферы не требуются — состав уже близок к оптимуму.</div>';

    const leaders = [...state.players].sort((a, b) => b.ep_next - a.ep_next).slice(0, 6).map((p, i) => `
      <div class="list-item" data-act="player-open" data-id="${p.player_id}" style="cursor:pointer">
        <div class="rank">${i + 1}</div>${UI.avatar(p.position_name)}
        <div class="grow" style="min-width:0"><div class="li-name">${E(p.player_name)}</div>
          <div class="li-sub">${E(p.club_name)} · ${M(p.now_cost)}</div></div>
        <div class="li-value pos">${N(p.ep_next, 1)}</div>
      </div>`).join('');

    const oddsInfo = (state.data && state.data.odds_info) || {};
    const topOdds = (oddsInfo.clubs || []).filter(c => c.odds !== null)
      .sort((a, b) => b.attack_mult - a.attack_mult).slice(0, 3)
      .map(c => `${E(c.club)} ×${N(c.attack_mult, 2)}`).join(', ');
    const oddsStrip = oddsInfo.set_count ? `<div class="alert alert-info" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
      <div class="grow"><b>Коэффициенты следующего матча заданы</b> для ${oddsInfo.set_count} из ${oddsInfo.clubs_total} клубов.
      ${topOdds ? `Максимальный множитель атаки: ${topOdds}.` : ''} Прогноз уже пересчитан.</div>
      <button class="btn btn-sm btn-primary" data-act="goto" data-page="odds">Изменить</button>
    </div>` : '';

    const diffHtml = state.diff ? `
      <div class="list-item"><div class="grow"><div class="li-name">Изменений цены</div><div class="li-sub">с прошлой загрузки</div></div><div class="li-value warn">${state.diff.price_changes}</div></div>
      <div class="list-item"><div class="grow"><div class="li-name">Прибавили очков</div><div class="li-sub">игроков в общей базе</div></div><div class="li-value pos">${state.diff.players_gained_points}</div></div>
      <div class="list-item"><div class="grow"><div class="li-name">Новых игроков</div><div class="li-sub">в последнем файле</div></div><div class="li-value">${state.diff.arrivals.length}</div></div>
      <div class="list-item"><div class="grow"><div class="li-name">Обновлений по травмам</div><div class="li-sub">из поля news</div></div><div class="li-value">${state.diff.news_changes.length}</div></div>
    ` : '<div class="empty-state">Загрузите второй CSV, чтобы увидеть изменения за неделю.</div>';

    return `
      ${demo ? `<div class="alert alert-info"><b>Демонстрационный состав.</b> Это автоматически собранный пример, а не ваша команда. Откройте «Мой состав» и замените игроков на своих — рекомендации пересчитаются.
        <div class="row" style="margin-top:10px"><button class="btn btn-sm btn-primary" data-act="goto" data-page="squad">Настроить состав</button><button class="btn btn-sm btn-ghost" data-act="dismiss-demo">Скрыть баннер</button></div></div>` : ''}
      ${!state.validation.valid ? `<div class="alert alert-warn"><b>Состав заполнен не полностью.</b> ${E((state.validation.errors || []).join(' '))}</div>` : ''}
      ${oddsStrip}
      ${kpis}
      <div class="split" style="margin-top:16px">
        <div class="card">
          <div class="card-head"><div><h2>${lineup && lineup.mode === 'wildcard' ? 'Оптимальный состав (пример)' : 'Ваш стартовый состав'}</h2>
            <div class="sub">Лучшие 11 игроков и капитан · прогноз на следующий тур</div></div>
            <span class="badge badge-green">${E(lineup ? lineup.formation : '—')}</span></div>
          ${lineup ? UI.pitchHTML(lineup.players, { formation: lineup.formation, clickable: true })
            : '<div class="empty-state">Расчёт состава… Заполните «Мой состав».</div>'}
        </div>
        <div>
          <div class="card">
            <div class="card-head"><div><h2>Что сделать сейчас</h2><div class="sub">Трансферы с учётом штрафов</div></div>
              ${quick ? `<span class="badge ${quick.num_transfers ? 'badge-purple' : 'badge-green'}">${quick.num_transfers} трансферов</span>` : ''}</div>
            ${recs}
            <button class="btn btn-primary" style="width:100%;margin-top:16px" data-act="goto" data-page="recommend">Все рекомендации ${UI.icon('arrow', 15)}</button>
          </div>
          ${chipsStrip()}
          <div class="card" style="margin-top:16px">
            <div class="card-head"><h3>Как считается прогноз</h3></div>
            <div class="formula">
              <code>Очки = 0.45 · xG/xA модель + 0.35 · форма + 0.20 · очки/тур</code><br/>
              Модель применяет реальные правила FPL к ожидаемым голам, ассистам и сухим матчам, учитывает травмы, ротацию и сложность календаря. Итог maximизирует точный MILP-решатель.
            </div>
            <button class="btn btn-ghost btn-sm" style="margin-top:12px" data-act="goto" data-page="settings">Изменить веса модели</button>
          </div>
        </div>
      </div>
      <div class="grid grid-3" style="margin-top:16px">
        <div class="card"><div class="card-head"><h3>Лидеры прогноза</h3><span class="badge badge-grey">Топ-6</span></div>${leaders}</div>
        <div class="card"><div class="card-head"><h3>Изменения недели</h3><span class="badge badge-grey">${state.snapshots.length} загрузок</span></div>${diffHtml}
          <button class="btn btn-ghost btn-sm" style="margin-top:12px;width:100%" data-act="goto" data-page="data">История загрузок</button></div>
        <div class="card"><div class="card-head"><h3>Параметры данных</h3></div>
          <div class="stat-grid">
            <div class="stat-box"><span>Игроков</span><strong>${state.players.length}</strong></div>
            <div class="stat-box"><span>Клубов</span><strong>${state.clubs.length}</strong></div>
            <div class="stat-box"><span>Туров</span><strong>${state.modelMeta.games_played || '—'}</strong></div>
            <div class="stat-box"><span>Загрузок</span><strong>${state.snapshots.length}</strong></div>
            <div class="stat-box"><span>Горизонт</span><strong>${state.settings.horizon || 'balanced'}</strong></div>
            <div class="stat-box"><span>Бюджет</span><strong>${M(state.settings.wildcard_budget)}</strong></div>
          </div>
          <div class="divider"></div>
          <div class="small muted">Активный файл: <b>${E((state.data.snapshot || {}).filename || '—')}</b><br/>
          Обновлён: ${E(((state.data.snapshot || {}).extracted_at || '').slice(0, 16).replace('T', ' '))}</div>
        </div>
      </div>`;
  }

  function kpi(label, value, sub, tone = '') {
    return `<div class="card kpi ${tone}"><div class="kpi-label">${E(label)}</div><div class="kpi-value">${value}</div><div class="kpi-sub">${E(sub)}</div></div>`;
  }

  function noDataCard() {
    return `<div class="card"><div class="empty-state"><div class="big">📊</div><b>Данных пока нет</b><br/>Загрузите CSV со статистикой игроков, чтобы построить команду.</div>
      <div style="text-align:center"><button class="btn btn-primary" data-act="upload-open">Загрузить CSV</button></div></div>`;
  }

  // --------------------------------------------------------------- recommend
  function renderRecommend() {
    if (!state.players.length) return noDataCard();
    const modes = [['transfers', 'Трансферы'], ['wildcard', 'Wildcard'], ['lineup', 'Только состав']];
    const horizons = (state.data.horizons || []).map(h => [h.code, h.label]);
    const r = state.result;
    return `
      <div class="card">
        <div class="card-head"><div><h2>Параметры расчёта</h2><div class="sub">Точная оптимизация с ограничениями FPL: 15 игроков, 11 в основе, максимум 3 из клуба, бюджет и штрафы</div></div>
          <div class="row"><span class="badge ${(state.data.odds_info || {}).set_count ? 'badge-green' : 'badge-grey'}">ставки ${(state.data.odds_info || {}).set_count || 0}/${(state.data.odds_info || {}).clubs_total || state.clubs.length}</span>
          <span class="badge badge-purple">MILP · HiGHS</span></div></div>
        <div class="grid grid-2" style="gap:18px">
          <div>
            <label class="field">Режим
              <div class="pill-group" id="mode-pills">${modes.map(([v, l]) => `<button class="pill accent ${state.opt.mode === v ? 'active' : ''}" data-act="opt-mode" data-value="${v}">${l}</button>`).join('')}</div>
            </label>
            <label class="field" style="margin-top:14px">Горизонт прогноза
              <div class="pill-group" id="horizon-pills">${horizons.map(([v, l]) => `<button class="pill ${state.opt.horizon === v ? 'active' : ''}" data-act="opt-horizon" data-value="${v}">${E(l)}</button>`).join('')}</div>
            </label>
          </div>
          <div class="form-row">
            <label class="field">Свободных трансферов<input type="number" id="opt-ft" min="0" max="5" step="1" value="${state.squad.free_transfers ?? 1}" /></label>
            <label class="field">Макс. трансферов<input type="number" id="opt-max" min="0" max="15" step="1" value="${state.settings.max_transfers ?? 5}" /></label>
            <label class="field">Деньги в банке, m<input type="number" id="opt-bank" min="0" max="50" step="0.1" value="${N(state.squad.bank ?? 0, 1)}" /></label>
          </div>
        </div>
        <div class="row wrap" style="margin-top:18px">
          <button class="btn btn-primary" id="run-optimize" data-act="run-optimize">${UI.icon('spark', 15)} Рассчитать</button>
          <button class="btn btn-ghost" data-act="compare-horizons">${UI.icon('chart', 15)} Сравнить горизонты</button>
          <button class="btn btn-ghost" data-act="model-info">${UI.icon('info', 15)} Как это считается</button>
          <button class="btn btn-ghost" data-act="goto" data-page="odds">${UI.icon('target', 15)} Коэффициенты</button>
        </div>
        <div class="small muted" style="margin-top:12px;line-height:1.6">Коэффициенты из ставок заданы только на <b>следующий матч</b>: в горизонте «Следующий тур» они учитываются полностью, в «Балансе» — примерно на 60%, в «Дистанции» — с весом ${N(state.settings.odds_future_weight ?? 0.2, 2)}.</div>
      </div>
      ${r && r.status === 'infeasible' ? `<div class="alert alert-error" style="margin-top:16px"><b>Решение не найдено.</b> ${E(r.message)} <div class="tiny">${E(r.details || '')}</div></div>` : ''}
      ${r && r.status === 'optimal' ? resultHtml(r) : `<div class="card" style="margin-top:16px"><div class="empty-state">Задайте параметры и нажмите «Рассчитать».</div></div>`}
      ${state.compare ? compareHtml(state.compare) : ''}`;
  }

  function resultHtml(r) {
    const notes = r.notes && r.notes.length ? `<div class="alert alert-warn" style="margin-top:16px">${r.notes.map(E).join('<br/>')}</div>` : '';
    const transfers = r.transfers && r.transfers.length ? r.transfers.map(t => `
      <div class="transfer">
        <div class="t-side">
          <div class="t-name">${E(t.out ? t.out.name : 'Свободный слот')}</div>
          <div class="t-meta">${E(t.out ? t.out.club : '—')} · ${M(t.out ? t.out.cost : 0)} · ${UI.posShort(t.position)}</div>
          ${t.out && t.out.news ? `<div class="t-meta warn">${E(String(t.out.news).slice(0, 60))}</div>` : ''}
        </div>
        <div class="t-arrow">${UI.icon('arrow', 18)}</div>
        <div class="t-side">
          <div class="t-name">${E(t.in.name)} <span class="badge badge-green" style="margin-left:4px">IN</span></div>
          <div class="t-meta">${E(t.in.club)} · ${M(t.in.cost)} · форма ${N(t.in.form, 1)} · xG ${N(t.in.xg90, 2)}</div>
          <div class="mini-tags">${(t.in.tags || []).slice(0, 3).map(tag => `<span class="tag">${E(tag)}</span>`).join('')}</div>
        </div>
        <div class="t-gain"><strong class="${UI.cls(t.gain)}">${S(t.gain, 1)}</strong><span>очков за горизонт</span>
          <div class="tiny ${UI.cls(-t.cost_delta)}">${S(t.cost_delta, 1)}m</div></div>
      </div>`).join('') : '<div class="empty-state">Оптимизатор не предлагает трансферов: текущий состав уже лучший в рамках правил.</div>';

    return `${notes}
      <div class="grid grid-4" style="margin-top:16px">
        ${kpi('Прогноз команды', N(r.projected_points, 1), `≈ ${N(r.projected_per_gw, 1)} очков за тур · ${E(r.horizon_label)}`, 'green')}
        ${kpi('Прирост к текущему', r.gain === null ? '—' : S(r.gain, 1), r.baseline_points !== null ? `было ${N(r.baseline_points, 1)} очков` : '', r.gain > 0 ? '' : 'amber')}
        ${kpi('Трансферы / штрафы', `${r.num_transfers} / ${r.hits}`, `−${N(r.hit_cost, 0)} очков за hits`, 'cyan')}
        ${kpi('Остаток бюджета', M(Math.max(0, r.budget_left)), `состав ${M(r.squad_cost)} · схема ${E(r.formation)}`, 'amber')}
      </div>
      <div class="card" style="margin-top:16px">
        <div class="card-head"><div><h2>Рекомендуемые трансферы</h2><div class="sub">Пары «продать → купить» с ожидаемым приростом очков</div></div>
          <span class="badge badge-grey">${r.transfers.length}</span></div>
        ${transfers}
        <div class="row wrap" style="margin-top:18px">
          <button class="btn btn-green" data-act="apply-result">${UI.icon('check', 15)} Применить состав</button>
          <button class="btn btn-ghost" data-act="export-result">${UI.icon('download', 15)} Скачать CSV</button>
          <button class="btn btn-ghost" data-act="copy-result">Скопировать список</button>
        </div>
      </div>
      <div class="card" style="margin-top:16px">
        <div class="card-head"><div><h2>Оптимальный состав</h2><div class="sub">Капитан даёт двойные очки · NEW — новые игроки</div></div>
          <div class="row"><span class="badge badge-purple">${E(r.formation)}</span><span class="badge badge-green">${E(r.horizon_label)}</span></div></div>
        ${UI.pitchHTML(r.players, { formation: r.formation, clickable: true })}
      </div>`;
  }

  function compareHtml(rows) {
    return `<div class="card" style="margin-top:16px">
      <div class="card-head"><div><h2>Сравнение горизонтов</h2><div class="sub">Один и тот же состав, разные цели оптимизации</div></div>
        <button class="icon-btn" data-act="hide-compare" title="Скрыть">${UI.icon('close', 14)}</button></div>
      <div class="table-wrap"><table><thead><tr><th>Горизонт</th><th>Прогноз</th><th>Трансферы</th><th>Штрафы</th><th>Состав</th><th>Капитан</th></tr></thead><tbody>
      ${rows.map(row => `<tr><td><b>${E(row.label)}</b><div class="li-sub">${N(row.effective_games, 2)} приведённых тура</div></td>
        <td class="pos">${N(row.projected_points, 1)}</td><td>${row.num_transfers}</td><td>${row.hits}</td>
        <td class="small">${E(row.formation)} · ${M(row.squad_cost)}</td>
        <td>${E((state.byId[row.captain_id] || {}).player_name || row.captain_id)}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="small muted" style="margin-top:12px">Короткий горизонт чаще советует оставить состав: штраф в ${N(state.settings.hit_cost, 0)} очка сложнее отбить за один тур. Длинный горизонт окупает трансферы за счёт дистанции.</div>
    </div>`;
  }

  async function compareHorizons() {
    try {
      UI.toast('Считаем три сценария…');
      const codes = (state.data.horizons || []).map(h => h.code);
      const results = await Promise.all(codes.map(code => api.optimize({
        mode: state.opt.mode, horizon: code,
        free_transfers: Number(elValue('opt-ft', state.squad.free_transfers ?? 1)),
        max_transfers: Number(elValue('opt-max', state.settings.max_transfers ?? 5)),
        bank: Number(elValue('opt-bank', state.squad.bank ?? 0)),
      })));
      state.compare = results.map((r, i) => ({ ...r, label: codes[i] === 'next' ? 'Следующий тур' : codes[i] === 'balanced' ? 'Баланс (3 тура)' : 'Дистанция (6 туров)' }))
        .filter(r => r.status === 'optimal');
      render();
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  // ----------------------------------------------------------------- players
  function renderPlayers() {
    if (!state.players.length) return noDataCard();
    const f = state.filters;
    const epField = f.epField;
    let list = state.players.filter(p => {
      if (f.search && !`${p.player_name} ${p.club_name}`.toLowerCase().includes(f.search.toLowerCase())) return false;
      if (f.position && p.position_name !== f.position) return false;
      if (f.club && p.club_name !== f.club) return false;
      if (f.minMinutes && p.minutes < f.minMinutes) return false;
      if (f.onlyFit && (p.news || p.availability < 0.7)) return false;
      return true;
    });
    const dir = f.dir;
    list.sort((a, b) => {
      let av = a[f.sort], bv = b[f.sort];
      if (typeof av === 'string') return dir * av.localeCompare(bv);
      return dir * ((Number(av) || 0) - (Number(bv) || 0));
    });
    const pages = Math.max(1, Math.ceil(list.length / f.perPage));
    if (f.page > pages) f.page = pages;
    const shown = list.slice((f.page - 1) * f.perPage, f.page * f.perPage);
    const inSquad = new Set((state.squad.player_ids || []).map(Number));
    const locked = new Set((state.settings.locked || []).map(Number));
    const banned = new Set((state.settings.banned || []).map(Number));

    const columns = [
      ['player_name', 'Игрок'], ['position_name', 'Поз'], ['club_name', 'Клуб'],
      ['now_cost', 'Цена'], [epField, 'Прогноз'], ['form', 'Форма'],
      ['xg90', 'xG/90'], ['xa90', 'xA/90'], ['xgc90', 'xGC/90'],
      ['minutes', 'Мин'], ['selected_by_percent', 'Влад.%'], ['cost_change_event', 'Δ цены'],
      ['odds_points', 'Ставки'],
    ];
    const numericCols = ['now_cost', epField, 'form', 'xg90', 'xa90', 'xgc90', 'minutes',
      'selected_by_percent', 'cost_change_event', 'odds_points'];
    const head = columns.map(([key, label]) => `<th class="sortable ${numericCols.includes(key) ? 'num' : ''}" data-act="sort" data-col="${key}">${label}${f.sort === key ? (dir < 0 ? ' ↓' : ' ↑') : ''}</th>`).join('');

    const body = shown.map(p => `<tr class="clickable" data-act="player-open" data-id="${p.player_id}">
      <td class="cell-name"><div class="pname">${E(p.player_name)}</div>${p.news ? `<div class="li-sub warn">${E(String(p.news).slice(0, 42))}</div>` : ''}</td>
      <td data-label="Поз"><span class="badge badge-grey">${UI.posShort(p.position_name)}</span></td>
      <td class="pclub" data-label="Клуб">${E(p.club_name)}</td>
      <td class="num" data-label="Цена">${N(p.now_cost, 1)}</td>
      <td class="num pos" data-label="Прогноз"><b>${N(p[epField], 2)}</b></td>
      <td class="num" data-label="Форма">${N(p.form, 1)}</td>
      <td class="num" data-label="xG/90">${N(p.xg90, 2)}</td>
      <td class="num" data-label="xA/90">${N(p.xa90, 2)}</td>
      <td class="num" data-label="xGC/90">${N(p.xgc90, 2)}</td>
      <td class="num muted" data-label="Минуты">${p.minutes}</td>
      <td class="num" data-label="Владение">${N(p.selected_by_percent, 1)}%</td>
      <td class="num ${UI.cls(p.cost_change_event)}" data-label="Δ цены">${S(p.cost_change_event, 1)}</td>
      <td class="num ${UI.cls(p.odds_points)}" data-label="Ставки"><b>${S(p.odds_points, 2)}</b></td>
      <td class="cell-action"><button class="btn btn-sm ${inSquad.has(Number(p.player_id)) ? 'btn-ghost' : 'btn-primary'}" data-act="toggle-squad" data-id="${p.player_id}">
        ${inSquad.has(Number(p.player_id)) ? '− убрать' : '+ в состав'}</button></td>
    </tr>`).join('');

    return `<div class="card">
      <div class="card-head"><div><h2>База игроков</h2><div class="sub">Найдено ${list.length} из ${state.players.length} · прогноз в очках за тур</div></div>
        <select id="ep-field" class="filter-select" data-change="ep-field">
          <option value="ep_next" ${epField === 'ep_next' ? 'selected' : ''}>Прогноз: следующий тур</option>
          <option value="ep_balanced" ${epField === 'ep_balanced' ? 'selected' : ''}>Прогноз: баланс</option>
          <option value="ep_season" ${epField === 'ep_season' ? 'selected' : ''}>Прогноз: дистанция</option>
        </select></div>
      <div class="row wrap" style="gap:10px;margin-bottom:14px">
        <div class="filter-search"><input type="search" id="player-search" placeholder="Поиск игрока…" value="${E(f.search)}" data-change="search" /></div>
        <div class="pill-group">${['', ...UI.POS_ORDER].map(pos => `<button class="pill ${f.position === pos ? 'active' : ''}" data-act="filter-pos" data-value="${pos}">${pos ? UI.posShort(pos) : 'Все'}</button>`).join('')}</div>
        <select class="filter-select" data-change="club"><option value="">Все клубы</option>${state.clubs.map(c => `<option value="${E(c)}" ${f.club === c ? 'selected' : ''}>${E(c)}</option>`).join('')}</select>
        <select class="filter-select" data-change="min-minutes"><option value="0">Любые минуты</option>
          <option value="180" ${f.minMinutes == 180 ? 'selected' : ''}>от 180 минут</option>
          <option value="450" ${f.minMinutes == 450 ? 'selected' : ''}>от 450 минут</option></select>
        <label class="switch"><input type="checkbox" data-change="only-fit" ${f.onlyFit ? 'checked' : ''}/> Без травм</label>
        ${locked.size || banned.size ? `<span class="badge badge-purple">заблок.: ${locked.size} · искл.: ${banned.size}</span>` : ''}
      </div>
      <div class="table-wrap"><table><thead><tr>${head}<th></th></tr></thead><tbody>${body || '<tr><td colspan="14" class="empty-state">Ничего не найдено</td></tr>'}</tbody></table></div>
      <div class="row spread" style="margin-top:14px">
        <div class="small muted">Страница ${f.page} из ${pages}</div>
        <div class="row"><button class="btn btn-sm btn-ghost" data-act="page" data-value="${f.page - 1}" ${f.page <= 1 ? 'disabled' : ''}>←</button>
          <button class="btn btn-sm btn-ghost" data-act="page" data-value="${f.page + 1}" ${f.page >= pages ? 'disabled' : ''}>→</button></div>
      </div>
    </div>`;
  }

  async function openPlayer(id) {
    try {
      const data = await api.playerDetail(Number(id));
      const p = data.player;
      const breakdown = Object.entries(p.breakdown || {}).map(([label, value]) => ({ label, value }));
      const inSquad = (state.squad.player_ids || []).map(Number).includes(Number(id));
      const locked = (state.settings.locked || []).map(Number).includes(Number(id));
      const banned = (state.settings.banned || []).map(Number).includes(Number(id));
      UI.modal({
        drawer: true,
        title: E(p.player_name),
        subtitle: `${E(p.club_name)} · ${UI.posLabel(p.position_name)} · ${M(p.now_cost)}`,
        body: `
          <div class="grid grid-3" style="gap:9px">
            <div class="card kpi green" style="padding:12px"><div class="kpi-label">Следующий тур</div><div class="kpi-value" style="font-size:21px">${N(p.ep_next, 2)}</div></div>
            <div class="card kpi" style="padding:12px"><div class="kpi-label">Дистанция</div><div class="kpi-value" style="font-size:21px">${N(p.ep_season, 2)}</div></div>
            <div class="card kpi cyan" style="padding:12px"><div class="kpi-label">Очки/цена</div><div class="kpi-value" style="font-size:21px">${N(p.value_next, 2)}</div></div>
          </div>
          ${p.news ? `<div class="alert alert-warn" style="margin-top:14px">${E(p.news)}</div>` : ''}
          <div class="section-title">Из чего складывается прогноз</div>
          ${UI.barRows(breakdown)}
          <div class="section-title">Ключевая статистика</div>
          <div class="stat-grid">
            <div class="stat-box"><span>Матчей в основе</span><strong>${p.starts}</strong></div>
            <div class="stat-box"><span>Минут</span><strong>${p.minutes}</strong></div>
            <div class="stat-box"><span>Очков всего</span><strong>${p.total_points}</strong></div>
            <div class="stat-box"><span>Форма</span><strong>${N(p.form, 1)}</strong></div>
            <div class="stat-box"><span>xG / xA</span><strong>${N(p.expected_goals, 1)} / ${N(p.expected_assists, 1)}</strong></div>
            <div class="stat-box"><span>xGC/90</span><strong>${N(p.xgc90, 2)}</strong></div>
            <div class="stat-box"><span>Готовность</span><strong>${Math.round(p.availability * 100)}%</strong></div>
            <div class="stat-box"><span>Владение</span><strong>${N(p.selected_by_percent, 1)}%</strong></div>
            <div class="stat-box"><span>FDR клуба</span><strong>${N(p.fdr, 0)}</strong></div>
          </div>
          <div class="section-title">История загрузок · форма</div>
          ${UI.sparkline(data.history.map(h => h.form), data.history.map(h => h.label), '#00e08a')}
          <div class="section-title">Цена</div>
          ${UI.sparkline(data.history.map(h => h.cost), data.history.map(h => h.label), '#a17bff')}
          <div class="row wrap" style="margin-top:18px">
            <button class="btn ${inSquad ? 'btn-ghost' : 'btn-primary'}" data-act="toggle-squad" data-id="${p.player_id}">${inSquad ? 'Убрать из состава' : 'Добавить в состав'}</button>
            <button class="btn ${locked ? 'btn-primary' : 'btn-ghost'}" data-act="toggle-lock" data-id="${p.player_id}">${UI.icon('lock', 14)} ${locked ? 'Не блокировать' : 'Не продавать'}</button>
            <button class="btn ${banned ? 'btn-danger' : 'btn-ghost'}" data-act="toggle-ban" data-id="${p.player_id}">${banned ? 'Вернуть' : 'Исключить'}</button>
          </div>`,
      });
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  // ------------------------------------------------------------------- squad
  function renderSquad() {
    if (!state.players.length) return noDataCard();
    const v = state.validation;
    const ids = (state.squad.player_ids || []).map(Number);
    const captain = Number(state.squad.captain_id);
    const vice = Number(state.squad.vice_id);
    const locked = (state.settings.locked || []).map(Number);
    const groups = UI.POS_ORDER.map(pos => {
      const players = ids.map(id => state.byId[id]).filter(p => p && p.position_name === pos);
      const quota = (state.data.positions.find(x => x.code === pos) || {}).quota || 0;
      const slots = players.map(p => `
        <div class="slot filled">
          <div class="slot-body">
            ${UI.avatar(pos)}
            <div class="grow" style="min-width:0;cursor:pointer" data-act="player-open" data-id="${p.player_id}">
              <div class="li-name">${E(p.player_name)}</div>
              <div class="li-sub">${E(p.club_name)} · ${M(p.now_cost)} · <span class="pos">${N(p.ep_balanced, 1)}</span></div>
            </div>
          </div>
          <div class="slot-actions">
            <button title="Капитан" class="${captain === Number(p.player_id) ? 'on' : ''}" data-act="set-captain" data-id="${p.player_id}">К</button>
            <button title="Вице-капитан" class="${vice === Number(p.player_id) ? 'on' : ''}" data-act="set-vice" data-id="${p.player_id}">В</button>
            <button title="Не продавать" class="${locked.includes(Number(p.player_id)) ? 'on' : ''}" data-act="toggle-lock" data-id="${p.player_id}">${UI.icon('lock', 12)}</button>
            <button title="Убрать" data-act="remove-from-squad" data-id="${p.player_id}">×</button>
          </div>
        </div>`).join('');
      const empty = Array.from({ length: Math.max(0, quota - players.length) }, () =>
        `<div class="slot empty" data-act="slot-add" data-pos="${pos}">+ добавить ${UI.posShort(pos)}</div>`).join('');
      return `<div class="squad-group">
        <div class="squad-group-head"><h3>${UI.posLabel(pos)}</h3>
          <div class="quota-bar ${players.length > quota ? 'over' : ''}"><i style="width:${Math.min(100, players.length / Math.max(quota, 1) * 100)}%"></i></div>
          <span class="small muted">${players.length} / ${quota}</span></div>
        <div class="slot-grid">${slots}${empty}</div></div>`;
    }).join('');

    const clubCounts = {};
    ids.forEach(id => { const p = state.byId[id]; if (p) clubCounts[p.club_name] = (clubCounts[p.club_name] || 0) + 1; });
    const overClubs = Object.entries(clubCounts).filter(([, c]) => c > (state.settings.max_per_club || 3));

    return `
      ${state.squad.is_demo ? '<div class="alert alert-info">Сейчас показан <b>демонстрационный состав</b>. Замените игроков на своих — это основа для всех рекомендаций.</div>' : ''}
      ${v.errors && v.errors.length ? `<div class="alert alert-error"><b>Состав не проходит проверку FPL:</b><ul>${v.errors.map(e => `<li>${E(e)}</li>`).join('')}</ul></div>` : '<div class="alert alert-success">✓ Состав корректен: лимиты позиций, клубов и бюджета соблюдены.</div>'}
      ${state.missing.length ? `<div class="alert alert-warn">${state.missing.length} игрок(ов) из состава нет в последнем CSV: ${state.missing.map(m => E(m.name)).join(', ')}. Они будут считаться проданными при расчёте.</div>` : ''}
      <div class="card">
        <div class="card-head"><div><h2>Параметры команды</h2><div class="sub">Изменения сохраняются сразу</div></div>
          <span class="badge ${v.valid ? 'badge-green' : 'badge-red'}">${v.valid ? 'готов к расчёту' : 'есть ошибки'}</span></div>
        <div class="form-row">
          <label class="field">Деньги в банке, m<input type="number" id="squad-bank" min="0" max="50" step="0.1" value="${N(state.squad.bank || 0, 1)}" data-change="squad-bank"/></label>
          <label class="field">Свободные трансферы<input type="number" id="squad-ft" min="0" max="5" step="1" value="${state.squad.free_transfers ?? 1}" data-change="squad-ft"/></label>
          <label class="field">Стоимость состава <input type="text" value="${M(v.cost || 0)}" disabled /></label>
          <label class="field">Общая ценность <input type="text" value="${M(v.team_value || 0)}" disabled /></label>
        </div>
        <div class="row wrap" style="margin-top:14px">
          <button class="btn btn-primary" data-act="squad-save">${UI.icon('check', 15)} Сохранить</button>
          <button class="btn btn-ghost" data-act="squad-demo">Сгенерировать демо</button>
          <button class="btn btn-ghost" data-act="squad-clear">Очистить</button>
          <button class="btn btn-ghost" data-act="goto" data-page="players">Найти игрока ${UI.icon('arrow', 14)}</button>
          <button class="btn btn-ghost" data-act="profile-export" data-id="${(state.activeProfile || {}).id}">${UI.icon('download', 14)} Выгрузить в файл</button>
        </div>
        ${overClubs.length ? `<div class="alert alert-error" style="margin-top:14px">Превышен лимит игроков из клуба: ${overClubs.map(([c, n]) => `${E(c)} (${n})`).join(', ')}</div>` : ''}
      </div>
      <div class="card" style="margin-top:16px">
        <div class="card-head"><div><h2>Состав из 15 игроков</h2><div class="sub">«К» — капитан, «В» — вице-капитан, замок — не продавать при оптимизации</div></div>
          <div class="row"><span class="badge badge-grey">${ids.length} / 15</span><span class="badge badge-purple">${Object.keys(clubCounts).length} клубов</span></div></div>
        ${groups}
      </div>`;
  }

  async function saveSquadPatch(patch, { silent = false } = {}) {
    Object.assign(state.squad, patch);
    try {
      const res = await api.saveSquad(state.squad);
      state.squad = res.squad;
      state.validation = res.validation;
      if (!silent) UI.toast('Состав сохранён');
      state.result = null; state.lineup = null; state.quick = null;
      render();
      computeDashboard();
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  function openSlotPicker(pos) {
    const candidates = state.players.filter(p => p.position_name === pos && !(state.squad.player_ids || []).map(Number).includes(Number(p.player_id)))
      .sort((a, b) => b.ep_balanced - a.ep_balanced).slice(0, 60);
    UI.modal({
      wide: true, title: `Добавить: ${UI.posLabel(pos)}`,
      subtitle: 'Отсортировано по прогнозируемым очкам',
      body: `<div class="table-wrap" style="max-height:60vh;overflow-y:auto"><table><thead><tr><th>Игрок</th><th>Клуб</th><th class="num">Цена</th><th class="num">Прогноз</th><th class="num">Форма</th><th></th></tr></thead><tbody>
        ${candidates.map(p => `<tr><td class="pname">${E(p.player_name)}</td><td class="pclub">${E(p.club_name)}</td><td class="num">${M(p.now_cost)}</td>
          <td class="num pos">${N(p.ep_balanced, 2)}</td><td class="num">${N(p.form, 1)}</td>
          <td><button class="btn btn-sm btn-primary" data-act="add-to-squad" data-id="${p.player_id}">+</button></td></tr>`).join('')}
      </tbody></table></div>`,
    });
  }

  // ---------------------------------------------------------------- profiles
  const TRANSLIT = { а:'a', б:'b', в:'v', г:'g', д:'d', е:'e', ё:'e', ж:'zh', з:'z', и:'i',
    й:'y', к:'k', л:'l', м:'m', н:'n', о:'o', п:'p', р:'r', с:'s', т:'t', у:'u', ф:'f',
    х:'kh', ц:'ts', ч:'ch', ш:'sh', щ:'sch', ъ:'', ы:'y', ь:'', э:'e', ю:'yu', я:'ya' };

  function slugify(value) {
    const text = String(value || '').toLowerCase().split('').map(c => (c in TRANSLIT ? TRANSLIT[c] : c)).join('');
    return text.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'team';
  }

  function initial(name) {
    return (String(name || '?').trim()[0] || '?').toUpperCase();
  }

  function plural(n, one, few, many) {
    const abs = Math.abs(n) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return many;
    if (last === 1) return one;
    if (last >= 2 && last <= 4) return few;
    return many;
  }

  function downloadJson(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function profileStats(profile) {
    const bits = [];
    bits.push(profile.squad_size ? `${profile.squad_size}/15 игроков` : 'состав не задан');
    if (profile.is_demo) bits.push('демо');
    if (profile.chips_used) bits.push(`чипов использовано: ${profile.chips_used}`);
    return bits.join(' · ');
  }

  function resetComputed() {
    state.result = null;
    state.lineup = null;
    state.quick = null;
    state.compare = null;
    state.chips = null;
    state.chipPeriod = null;
    state.odds = null;
    state.uploadResult = null;
  }

  async function afterProfileChange(message) {
    resetComputed();
    await loadBootstrap();
    await computeDashboard();
    if (state.page === 'profiles') render();
    if (message) UI.toast(message);
  }

  async function refreshProfiles() {
    try {
      const res = await api.profiles();
      state.profiles = res.profiles || [];
      state.activeProfile = res.active || {};
      updateChrome();
      if (state.page === 'profiles') render();
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  async function switchProfile(id) {
    const target = (state.profiles || []).find(p => Number(p.id) === Number(id));
    if (target && target.active) { UI.closeModal(); return; }
    try {
      const res = await api.activateProfile(id);
      UI.closeModal();
      await afterProfileChange(`Профиль: ${res.active.name}`);
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  function openProfileSwitcher() {
    const profiles = state.profiles || [];
    const body = `
      <div class="profile-picker">
        ${profiles.map(p => `
          <button class="profile-pick ${p.active ? 'active' : ''}" data-act="profile-switch" data-id="${p.id}">
            <span class="profile-avatar">${E(initial(p.name))}</span>
            <span class="grow" style="min-width:0">
              <span class="li-name">${E(p.name)}${p.active ? ' <span class="badge badge-green">активен</span>' : ''}</span>
              <span class="li-sub">${E(profileStats(p))}</span>
            </span>
            ${p.active ? '' : `${UI.icon('enter', 16)}`}
          </button>`).join('')}
      </div>
      <div class="row wrap" style="margin-top:16px">
        <button class="btn btn-primary btn-sm" data-act="profile-create-open">${UI.icon('plus', 14)} Новый профиль</button>
        <button class="btn btn-ghost btn-sm" data-act="profile-manage">Управление и выгрузка</button>
      </div>`;
    UI.modal({ title: 'Профили', subtitle: 'У каждого профиля свой состав, настройки и чипы', body });
  }

  function renderProfiles() {
    const profiles = state.profiles || [];
    const active = state.activeProfile || profiles.find(p => p.active) || {};
    const rows = profiles.map(p => `
      <div class="profile-row ${p.active ? 'active' : ''}">
        <span class="avatar-lg">${E(initial(p.name))}</span>
        <div class="grow" style="min-width:0">
          <div class="p-name">${E(p.name)}
            ${p.active ? '<span class="badge badge-green">активен</span>' : ''}
            ${p.is_demo ? '<span class="badge badge-grey">демо</span>' : ''}</div>
          <div class="p-meta">${E(profileStats(p))}</div>
        </div>
        <div class="profile-actions">
          ${p.active ? '' : `<button class="btn btn-sm btn-primary" data-act="profile-switch" data-id="${p.id}">${UI.icon('enter', 13)} Переключиться</button>`}
          <button class="btn btn-sm btn-ghost" data-act="profile-export" data-id="${p.id}" title="Скачать JSON с составом">${UI.icon('download', 13)} Выгрузить</button>
          <button class="btn btn-sm btn-ghost" data-act="profile-rename" data-id="${p.id}" title="Переименовать">${UI.icon('pencil', 13)}</button>
          <button class="btn btn-sm btn-ghost" data-act="profile-duplicate" data-id="${p.id}" title="Создать копию">${UI.icon('copy', 13)}</button>
          ${profiles.length > 1 ? `<button class="btn btn-sm btn-danger" data-act="profile-delete" data-id="${p.id}" title="Удалить">${UI.icon('trash', 13)}</button>` : ''}
        </div>
      </div>`).join('');

    const usedChips = profiles.reduce((sum, p) => sum + (p.chips_used || 0), 0);
    return `
      <div class="card">
        <div class="card-head">
          <div><h2>Профили</h2><div class="sub">Каждый профиль — своя команда: состав, банк, настройки модели и чипы. Данные игроков общие.</div></div>
          <span class="badge badge-purple">${profiles.length} ${plural(profiles.length, 'профиль', 'профиля', 'профилей')}</span>
        </div>
        ${rows}
        <div class="divider"></div>
        <div class="grid grid-2" style="gap:16px">
          <div>
            <div class="section-title" style="margin-top:0">Новый профиль</div>
            <label class="field">Название
              <input type="text" id="new-profile-name" maxlength="60" placeholder="Например: Основная команда" />
            </label>
            <label class="switch" style="margin-top:10px">
              <input type="checkbox" id="new-profile-copy" checked /> Скопировать состав и настройки активного
            </label>
            <button class="btn btn-primary" style="margin-top:14px;width:100%" data-act="profile-create">
              ${UI.icon('plus', 15)} Создать профиль
            </button>
          </div>
          <div>
            <div class="section-title" style="margin-top:0">Текущий профиль</div>
            <div class="chip-metrics" style="grid-template-columns:1fr 1fr">
              <div class="chip-metric"><span>Состав</span><strong>${active.squad_size || 0} / 15</strong></div>
              <div class="chip-metric"><span>Чипов использовано</span><strong>${active.chips_used || 0} / 8</strong></div>
            </div>
            <button class="btn btn-ghost" style="margin-top:14px;width:100%" data-act="profile-export" data-id="${active.id}">
              ${UI.icon('download', 15)} Выгрузить команду в файл
            </button>
            <div class="small muted" style="margin-top:8px">JSON с составом, банком, ценами покупки, настройками и чипами. Его можно загрузить на другом компьютере.</div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:16px">
        <div class="card-head"><div><h2>Импорт и резервная копия</h2>
          <div class="sub">Всё восстанавливается из JSON: профили, составы, настройки, чипы</div></div>
          <span class="badge badge-grey">${usedChips} ${plural(usedChips, 'чип', 'чипа', 'чипов')} отмечено</span></div>
        <div class="dropzone small" id="profile-dropzone">
          <div class="dz-icon">${UI.icon('upload', 22)}</div>
          <div class="dz-title">Перетащите JSON или нажмите для выбора</div>
          <div class="dz-sub">Файл выгрузки FPL Helper (fpl-team-*.json или резервная копия)</div>
        </div>
        <div class="grid grid-2" style="gap:14px;margin-top:14px">
          <label class="field">Куда импортировать
            <select id="profile-import-mode">
              <option value="new">Как новый профиль (безопасно)</option>
              <option value="replace">Заменить текущий профиль</option>
            </select>
          </label>
          <label class="field">Название (необязательно)
            <input type="text" id="profile-import-name" maxlength="60" placeholder="Взять из файла" />
          </label>
        </div>
        <div class="divider"></div>
        <div class="row wrap">
          <button class="btn btn-ghost" data-act="profile-backup-all">${UI.icon('download', 15)} Скачать резервную копию (все профили)</button>
        </div>
      </div>

      <div class="callout" style="margin-top:16px">${UI.icon('info', 18)}<div>
        <b>Что входит в выгрузку.</b> Состав из 15 игроков, капитан и вице, банк, число свободных трансферов,
        цены покупки (для точного расчёта цены продажи), все настройки модели, сложность календаря,
        коэффициенты ставок и отметки о чипах. Статистика игроков не дублируется — она берётся из загруженного CSV.
      </div></div>`;
  }

  async function createProfileFromForm(activate = true) {
    const nameInput = document.getElementById('new-profile-name');
    const copyInput = document.getElementById('new-profile-copy');
    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) { UI.toast('Укажите название профиля', 'err'); return; }
    try {
      const res = await api.createProfile({
        name,
        copy_from: copyInput && copyInput.checked ? (state.activeProfile || {}).id : null,
        activate,
      });
      state.profiles = res.profiles;
      if (activate) {
        await afterProfileChange(`Создан профиль «${name}»`);
      } else {
        render();
        UI.toast(`Профиль «${name}» создан`);
      }
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  function renameProfileDialog(id) {
    const profile = (state.profiles || []).find(p => Number(p.id) === Number(id));
    if (!profile) return;
    const overlay = UI.modal({
      title: 'Название профиля',
      body: `<label class="field">Имя<input type="text" id="rename-profile-input" maxlength="60" value="${E(profile.name)}" /></label>`,
      actions: `<button class="btn btn-ghost" data-close>Отмена</button><button class="btn btn-primary" data-act="profile-rename-save" data-id="${id}">Сохранить</button>`,
    });
    const input = overlay.querySelector('#rename-profile-input');
    input.focus();
    input.select();
  }

  async function exportProfileToFile(id) {
    try {
      const payload = await api.exportProfile(id);
      const name = (payload.profile || {}).name || 'team';
      const stamp = new Date().toISOString().slice(0, 10);
      downloadJson(payload, `fpl-team-${slugify(name)}-${stamp}.json`);
      UI.toast(`Команда «${name}» выгружена в файл`);
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  async function exportAllProfiles() {
    try {
      const payload = await api.backup();
      const stamp = new Date().toISOString().slice(0, 10);
      downloadJson(payload, `fpl-helper-backup-${stamp}.json`);
      const n = (payload.profiles || []).length;
      UI.toast(`Резервная копия: ${n} ${plural(n, 'профиль', 'профиля', 'профилей')}`);
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
      reader.readAsText(file);
    });
  }

  async function importProfileFile(file) {
    if (!file) return;
    const modeSelect = document.getElementById('profile-import-mode');
    const nameInput = document.getElementById('profile-import-name');
    const mode = modeSelect ? modeSelect.value : 'new';
    let payload;
    try {
      const text = await readFileText(file);
      payload = JSON.parse(text);
    } catch (err) {
      UI.toast('Файл не похож на выгрузку FPL Helper: нужен JSON', 'err');
      return;
    }
    const body = { payload, activate: true };
    if (mode === 'replace') {
      const active = state.activeProfile || {};
      body.replace_profile_id = active.id;
      if (!window.confirm(`Заменить профиль «${active.name}» данными из файла? Текущий состав будет перезаписан.`)) return;
    }
    const name = nameInput ? nameInput.value.trim() : '';
    if (name && mode === 'new') body.name = name;
    try {
      const res = await api.importProfile(body);
      state.profiles = res.profiles;
      const imported = res.imported || res.active;
      await afterProfileChange(mode === 'replace'
        ? `Профиль «${imported.name}» восстановлен из файла`
        : `Импортирован профиль «${imported.name}»`);
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  // ------------------------------------------------------------------- chips
  const CHIP_STATUS_LABEL = { available: 'Доступен', planned: 'Запланирован', used: 'Использован' };
  const CHIP_VERDICT = {
    use: ['Играть сейчас', 'badge-green'],
    consider: ['Почти готов', 'badge-amber'],
    wait: ['Подождать', 'badge-grey'],
    planned: ['Запланирован', 'badge-amber'],
    used: ['Использован', 'badge-green'],
    locked: ['Откроется позже', 'badge-grey'],
    expired: ['Не использован', 'badge-red'],
    blocked: ['Нужен состав', 'badge-grey'],
  };

  async function loadChips(force = false) {
    try {
      state.chips = await api.chips(force);
      if (state.page === 'chips') render();
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  async function setChip(code, period, status) {
    if (state.chipBusy) return;
    const input = document.getElementById(`chip-gw-${code}-${period}`);
    const raw = input ? Number(input.value) : NaN;
    const gameweek = Number.isFinite(raw) && raw >= 1 ? Math.round(raw) : (state.chips || {}).gameweek;
    state.chipBusy = true;
    try {
      state.chips = await api.setChip(code, { period, status, gameweek });
      await loadBootstrap();
      UI.toast(status === 'used' ? 'Чип отмечен использованным'
        : status === 'planned' ? 'Чип запланирован'
        : 'Чип снова доступен');
      render();
    } catch (err) { UI.toast(err.message, 'err'); }
    finally { state.chipBusy = false; }
  }

  function chipCard(card, halfDef, current) {
    const status = card.status || 'available';
    // Chips of another half of the season are not "waiting" — they are simply
    // not playable yet (or were lost when the half ended).
    let verdict = card.verdict || status;
    if (!current) {
      if (halfDef.future) verdict = 'locked';
      else if (status === 'used') verdict = 'used';
      else if (status === 'planned') verdict = 'expired';
      else verdict = 'expired';
    }
    const [verdictLabel, verdictBadge] = CHIP_VERDICT[verdict] || CHIP_VERDICT.wait;
    const readiness = current && typeof card.readiness === 'number' ? card.readiness : null;
    const cls = ['chip-card',
      verdict === 'use' ? 'ready' : '',
      status === 'used' ? 'used' : '',
      (verdict === 'locked' || verdict === 'expired' || verdict === 'blocked') ? 'locked' : ''].join(' ');
    const gwInput = status !== 'used' ? `<label class="chip-gw"><span>GW</span>
        <input class="chip-gw-input" id="chip-gw-${card.code}-${halfDef.period}"
          type="number" min="${halfDef.from}" max="${halfDef.to}" step="1"
          value="${card.gameweek || (current ? state.chips.gameweek : halfDef.from)}" title="Игровой тур"/></label>` : '';
    let note = '';
    if (!current && halfDef.future) note = `Чип откроется в GW${halfDef.from}.`;
    else if (!current && halfDef.past) note = status === 'used'
      ? `Использован в GW${card.gameweek || '—'}.`
      : 'Половина сезона закончилась — этот чип не был использован.';
    const showPlayers = current && card.players && card.players.length
      && (card.code === 'triple_captain' || card.code === 'bench_boost');

    return `<div class="${cls}">
      <div class="chip-head">
        <div class="chip-emblem">${UI.icon(card.icon || 'zap', 18)}</div>
        <div class="grow" style="min-width:0">
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <div class="chip-title">${E(card.name)}</div>
            <span class="chip-status-pill ${status}">${CHIP_STATUS_LABEL[status] || status}</span>
          </div>
          <div class="chip-desc">${E(card.desc || '')}</div>
        </div>
        <span class="badge ${verdictBadge}">${verdictLabel}</span>
      </div>
      ${current ? `
        <div>
          <div class="chip-value">${E(card.value_label || '—')}${readiness !== null ? `<small>· готовность ${readiness}%</small>` : ''}</div>
          ${readiness !== null ? `<div class="chip-meter" style="margin-top:8px"><i style="width:${Math.max(3, Math.min(100, readiness))}%"></i></div>` : ''}
          ${card.headline ? `<div class="chip-meter-row"><span>${E(card.headline)}</span></div>` : ''}
        </div>
        ${card.reasons && card.reasons.length ? `<ul class="chip-reasons">${card.reasons.map(r => `<li>${E(r)}</li>`).join('')}</ul>` : ''}
        ${card.metrics && card.metrics.length ? `<div class="chip-metrics">${card.metrics.map(m => `<div class="chip-metric"><span>${E(m.label)}</span><strong>${E(m.value)}</strong></div>`).join('')}</div>` : ''}
        ${showPlayers ? `<div class="small muted">${card.players.map(p => E(p.name)).join(' · ')}</div>` : ''}
      ` : (note ? `<div class="small muted">${E(note)}</div>` : '')}
      <div class="chip-actions">
        ${current && status !== 'used' ? `${gwInput}
          <button class="btn btn-sm btn-primary" data-act="chip-use" data-chip="${card.code}" data-period="${halfDef.period}">${UI.icon('check', 13)} Использован</button>` : ''}
        ${status === 'available' ? `<button class="btn btn-sm btn-ghost" data-act="chip-plan" data-chip="${card.code}" data-period="${halfDef.period}">${current ? 'Запланировать' : 'Запланировать заранее'}</button>` : ''}
        ${status !== 'available' ? `<button class="btn btn-sm btn-ghost" data-act="chip-available" data-chip="${card.code}" data-period="${halfDef.period}">Вернуть в доступные</button>` : ''}
      </div>
    </div>`;
  }

  function renderChips() {
    if (!state.players.length) return noDataCard();
    const report = state.chips;
    if (!report) return `<div class="card"><div class="empty-state">Считаем готовность чипов…</div></div>`;
    const summary = report.summary || {};
    const defs = ((report.chips_meta || {}).definitions) || [];
    const halves = report.halves || [];
    const selected = state.chipPeriod || report.period;
    const halfDef = halves.find(h => h.period === selected) || halves[0] || { period: 1, label: '', from: 1, to: 19, chips: [] };
    const current = selected === report.period;

    const cards = (current ? report.chips : halfDef.chips).map(item => {
      const def = defs.find(d => d.code === item.code) || {};
      return chipCard({ ...def, ...item }, halfDef, current);
    }).join('');

    const tabs = halves.map(h => `
      <button class="chip-half ${h.period === selected ? 'active' : ''}" data-act="chip-half" data-value="${h.period}">
        <b>${E(h.label)}</b><span>GW${h.from}–${h.to}${h.is_current ? ' · сейчас' : ''}</span>
        <div class="chip-half-dots">${h.chips.map(c => `<i class="chip-dot ${c.status}" title="${E(c.name)}: ${CHIP_STATUS_LABEL[c.status] || c.status}"></i>`).join('')}</div>
      </button>`).join('');

    const next = report.next_action;
    const nextBlock = next ? `<div class="chip-next">
        <div class="gw">GW${next.gameweek}</div>
        <div class="txt grow"><b>${E(next.name)}</b> · ${E(next.value_label)}<br/>${E(next.headline)}</div>
        <span class="badge ${next.confidence === 'high' ? 'badge-green' : 'badge-amber'}">${next.confidence === 'high' ? 'уверенно' : 'рассмотреть'}</span>
      </div>`
      : `<div class="alert alert-info">Ни один чип пока не окупается. Ниже — условия, при которых его стоит включить.</div>`;

    const watch = (report.watch || []).length
      ? `<div class="card" style="margin-top:16px">
          <div class="card-head"><div><h3>Что отслеживать</h3><div class="sub">Чипы, до которых не хватает условий</div></div></div>
          ${report.watch.map(w => `<div class="list-item"><div class="grow"><div class="li-name">${E(w.name)}</div>
            <div class="li-sub">${E(w.headline)}</div></div><span class="badge badge-grey">подождать</span></div>`).join('')}
        </div>` : '';

    return `
      <div class="card">
        <div class="card-head">
          <div><h2>Чипы сезона</h2><div class="sub">Каждый чип даётся один раз в каждой половине сезона и не переносится</div></div>
          <div class="row wrap">
            <span class="badge badge-purple">${summary.available} из ${summary.total} доступно</span>
            <span class="badge badge-grey">за сезон ${summary.season_used} / ${summary.season_total}</span>
          </div>
        </div>
        ${(report.warnings || []).map(w => `<div class="alert alert-warn">${E(w)}</div>`).join('')}
        ${nextBlock}
        <div class="row wrap" style="margin-top:14px;justify-content:space-between;align-items:flex-end">
          <div class="chip-half-tabs">${tabs}</div>
          <label class="field" style="max-width:170px;margin:0">Следующий тур (GW)
            <input type="number" id="next-gw" min="1" max="38" step="1" value="${report.gameweek}" data-change="next-gw"/>
          </label>
        </div>
      </div>
      <div class="chip-grid" style="margin-top:16px">${cards}</div>
      ${watch}
      <div class="callout" style="margin-top:16px">${UI.icon('info', 18)}<div>
        <b>Как считается готовность.</b> Каждый чип сравнивается со своим порогом: Bench Boost — сумма прогноза четырёх запасных,
        Triple Captain — прогноз лучшего капитана, Free Hit — прирост идеальной основы на один тур, Wildcard — прирост
        неограниченных трансферов над планом с учётом штрафов. Порог — это точка, где чип окупается, а не гарантия.
        <br/><br/>
        Оценка честная для <b>ближайшего тура</b>: коэффициенты ставок есть только на него, а двойные туры в CSV не видны.
        Поэтому чипы Bench Boost и Triple Captain особенно стоит проверять в двойных турах — там их ценность выше.
      </div></div>
      <div class="row" style="margin-top:14px">
        <button class="btn btn-ghost btn-sm" data-act="chips-refresh">${UI.icon('refresh', 14)} Пересчитать</button>
        <button class="btn btn-danger btn-sm" data-act="chips-reset">Сбросить отметки</button>
      </div>`;
  }

  function chipsStrip() {
    const info = (state.data && state.data.chips_info) || {};
    if (!info.chips) return '';
    const rec = state.chips && state.chips.next_action;
    const pills = info.chips.map(c => {
      const badge = c.status === 'used' ? 'badge-green' : c.status === 'planned' ? 'badge-amber' : 'badge-purple';
      return `<span class="badge ${badge}" title="${E(c.name)}">${E(c.short)}${c.status === 'used' && c.gameweek ? ` · GW${c.gameweek}` : ''}</span>`;
    }).join(' ');
    return `<div class="card" style="margin-top:16px">
      <div class="card-head"><div><h3>Чипы</h3><div class="sub">GW${info.gameweek} · ${E(info.period_label)}</div></div>
        <span class="badge ${info.available_count ? 'badge-purple' : 'badge-grey'}">${info.available_count} из ${info.total}</span></div>
      <div class="row wrap" style="gap:6px">${pills}</div>
      ${rec ? `<div class="chip-next" style="margin-top:12px;padding:11px 13px">
          <div class="gw" style="font-size:20px">GW${rec.gameweek}</div>
          <div class="txt grow"><b>${E(rec.name)}</b><br/>${E(rec.value_label)}</div>
        </div>`
        : '<div class="small muted" style="margin-top:10px">Пока рано включать чипы — откройте раздел, чтобы увидеть условия.</div>'}
      <button class="btn btn-ghost btn-sm" style="margin-top:12px;width:100%" data-act="goto" data-page="chips">Открыть чипы</button>
    </div>`;
  }

  // ------------------------------------------------------------------- odds
  async function loadOdds() {
    try {
      state.odds = await api.getOdds();
      if (state.page === 'odds') render();
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  function oddsChip(value, invert = false) {
    const v = Number(value || 1);
    const diff = invert ? 1 - v : v - 1;
    const tone = diff > 0.02 ? 'up' : diff < -0.02 ? 'down' : 'neutral';
    return `<span class="odds-chip ${tone}">×${N(v, 2)}</span>`;
  }

  function oddsTemplate() {
    const neutral = state.oddsMode === 'win' ? '2.78' : '1.00';
    return state.clubs.map(c => `${c} ${neutral}`).join('\n');
  }

  function renderOdds() {
    if (!state.players.length) return noDataCard();
    const mode = state.oddsMode;
    const isWin = mode === 'win';
    const rep = state.odds;
    const saved = state.settings.odds || {};
    const clubs = rep ? rep.clubs : state.clubs.map(c => ({
      club: c, odds: saved[c] ?? null, probability: null,
      attack_mult: 1, defence_mult: 1, delta_goals: 0, total_extra_points: 0, players: [],
    }));
    const setCount = rep ? rep.set_count : Object.keys(saved).length;
    const total = clubs.length;
    const selected = state.oddsExpand && clubs.find(c => c.club === state.oddsExpand)
      ? state.oddsExpand
      : (clubs.find(c => c.odds !== null) || clubs[0] || {}).club;
    const detail = clubs.find(c => c.club === selected) || null;
    const strongest = [...clubs].filter(c => c.odds !== null)
      .sort((a, b) => b.attack_mult - a.attack_mult).slice(0, 3);
    const weakest = [...clubs].filter(c => c.odds !== null)
      .sort((a, b) => a.attack_mult - b.attack_mult).slice(0, 3);

    const rows = clubs.map(c => {
      const value = c.odds === null || c.odds === undefined ? '' : c.odds;
      const prob = c.probability !== null && c.probability !== undefined
        ? `${Math.round(c.probability * 100)}%` : '—';
      return `<tr class="${c.club === selected ? 'active' : ''}" data-act="odds-club" data-club="${E(c.club)}">
        <td><span class="pname">${E(c.club)}</span></td>
        <td><input class="odds-input ${value === '' ? 'empty' : ''}" type="number" step="0.01"
             min="${isWin ? 1.01 : 0.4}" max="${isWin ? 30 : 2}" value="${E(value)}" placeholder="—"
             data-change="odds-input" data-club="${E(c.club)}" title="${isWin ? 'Десятичный коэффициент на победу' : 'Множитель атаки'}"></td>
        <td class="small muted">${prob}</td>
        <td>${oddsChip(c.attack_mult)}</td>
        <td>${oddsChip(c.defence_mult, true)}</td>
        <td class="num ${UI.cls(c.delta_goals)}">${S(c.delta_goals, 2)}</td>
        <td class="num ${UI.cls(c.total_extra_points)}"><b>${S(c.total_extra_points, 1)}</b></td>
      </tr>`;
    }).join('');

    const detailRows = detail && detail.players.length ? detail.players.slice(0, 14).map(p => `
      <tr data-act="player-open" data-id="${p.player_id}" class="clickable">
        <td class="pname">${E(p.name)}</td>
        <td><span class="badge badge-grey">${UI.posShort(p.position)}</span></td>
        <td class="small muted">${Math.round(p.availability * 100)}%</td>
        <td><div class="row" style="gap:7px"><div class="share-track"><i style="width:${Math.min(100, p.share_goals * 100 / Math.max(0.0001, detail.players[0].share_goals))}%"></i></div>
          <span class="tiny muted">${N(p.share_goals * 100, 1)}%</span></div></td>
        <td class="num ${UI.cls(p.extra_goals)}">${S(p.extra_goals, 2)}</td>
        <td class="num ${UI.cls(p.extra_points)}"><b>${S(p.extra_points, 2)}</b></td>
      </tr>`).join('') : '<tr><td colspan="6" class="empty-state">Нет данных о распределении — загружаем…</td></tr>';

    return `
      <div class="card">
        <div class="card-head">
          <div><h2>Коэффициенты на следующий матч</h2>
            <div class="sub">Одно число на команду → множители атаки и обороны → бонус каждому игроку по его доле в xG/xA</div></div>
          <div class="row"><span class="badge ${setCount ? 'badge-green' : 'badge-grey'}">задано ${setCount} из ${total}</span>
            <span class="badge badge-purple">${isWin ? 'ставки 1X2' : 'готовый множитель'}</span></div>
        </div>
        <div class="grid grid-2" style="gap:18px">
          <div>
            <div class="odds-step"><div class="num-badge">1</div><div class="small muted">Укажите <b>десятичный коэффициент на победу</b> команды в следующем матче (например <b>1.85</b>). Чем ниже коэффициент — тем сильнее команда и тем выше прогноз её игроков. Нейтральное значение ≈ <b>2.78</b>.</div></div>
            <div class="odds-step"><div class="num-badge">2</div><div class="small muted">Коэффициент переводится в вероятность победы и множители <b>атаки</b> (xG/ассисты) и <b>обороны</b> (xGC → сухие матчи).</div></div>
            <div class="odds-step"><div class="num-badge">3</div><div class="small muted">Дополнительные голы и ассисты <b>распределяются по игрокам</b> пропорционально их ожидаемому вкладу и вероятности выйти на поле — звезда получает больше, запасной почти ничего.</div></div>
            <div class="divider"></div>
            <label class="field">Тип коэффициента
              <div class="pill-group"><button class="pill accent ${isWin ? 'active' : ''}" data-act="odds-mode" data-value="win">Коэффициент ставок (1X2)</button>
              <button class="pill accent ${!isWin ? 'active' : ''}" data-act="odds-mode" data-value="direct">Готовый множитель атаки</button></div></label>
            <div class="small muted" style="margin-top:8px">${isWin
              ? 'Диапазон 1.01–30.00. Низкий коэффициент = лёгкий матч.'
              : 'Диапазон 0.40–2.00. 1.00 = нейтрально, 1.20 = на 20% больше ожидаемых голов.'}</div>
          </div>
          <div>
            <label class="field">Быстрый ввод списком <span class="tiny muted">одна строка — одна команда</span></label>
            <textarea class="odds-textarea" id="odds-draft" data-input="odds-draft"
              placeholder="Arsenal 1.85&#10;Man City;1.55&#10;Spurs: 2.40&#10;Sunderland 7.50">${E(state.oddsDraft)}</textarea>
            <div class="row wrap" style="margin-top:10px">
              <button class="btn btn-primary btn-sm" data-act="odds-apply" data-replace="0">${UI.icon('plus', 14)} Добавить / обновить</button>
              <button class="btn btn-ghost btn-sm" data-act="odds-apply" data-replace="1">Заменить всё</button>
              <button class="btn btn-ghost btn-sm" data-act="odds-template">Вставить шаблон</button>
              <button class="btn btn-danger btn-sm" data-act="odds-clear">Очистить всё</button>
            </div>
            ${state.oddsErrors.length ? `<div class="alert alert-warn" style="margin-top:10px">${state.oddsErrors.map(E).join('<br/>')}</div>` : ''}
            <div class="small muted" style="margin-top:10px">Можно писать короткие названия: <b>Man Utd, Spurs, Forest, Palace, Villa</b>. Разделитель — пробел, <code>;</code> или <code>:</code>.</div>
          </div>
        </div>
      </div>

      ${setCount ? `<div class="card" style="margin-top:16px">
        <div class="card-head"><div><h3>Эффект по лиге</h3><div class="sub">Суммарный прирост прогноза по всем игрокам клуба на следующий тур</div></div></div>
        <div class="grid grid-2" style="gap:14px">
          <div><div class="section-title" style="margin-top:0">Самые сильные по ставкам</div>
            ${strongest.map(c => `<div class="list-item"><div class="grow"><div class="li-name">${E(c.club)}</div>
              <div class="li-sub">кф. ${N(c.odds, 2)} · атака ×${N(c.attack_mult, 2)}</div></div>
              <div class="li-value pos">${S(c.total_extra_points, 1)}</div></div>`).join('')}</div>
          <div><div class="section-title" style="margin-top:0">Самые слабые по ставкам</div>
            ${weakest.map(c => `<div class="list-item"><div class="grow"><div class="li-name">${E(c.club)}</div>
              <div class="li-sub">кф. ${N(c.odds, 2)} · атака ×${N(c.attack_mult, 2)}</div></div>
              <div class="li-value neg">${S(c.total_extra_points, 1)}</div></div>`).join('')}</div>
        </div></div>` : ''}

      <div class="card" style="margin-top:16px">
        <div class="card-head"><div><h2>Коэффициенты по командам</h2>
          <div class="sub">Нажмите на строку, чтобы увидеть распределение по игрокам. Пустое поле = нейтральный матч.</div></div>
          <span class="badge badge-grey">${total} клубов</span></div>
        <div class="table-wrap"><table class="odds-table"><thead><tr>
          <th>Клуб</th><th>${isWin ? 'Коэффициент' : 'Множитель'}</th><th>Вер. победы</th>
          <th>Атака</th><th>xGC</th><th class="num">Δ голов</th><th class="num">Σ очков</th>
        </tr></thead><tbody>${rows}</tbody></table></div>
        <div class="odds-legend" style="margin-top:12px">
          <span><b>Атака</b> — множитель ожидаемых голов и ассистов</span>
          <span><b>xGC</b> — множитель пропущенных голов (ниже = больше сухих матчей)</span>
          <span><b>Σ очков</b> — сумма поправок всех игроков клуба</span>
        </div>
      </div>

      <div class="card" style="margin-top:16px">
        <div class="card-head"><div><h2>Распределение: ${E(detail ? detail.club : '—')}</h2>
          <div class="sub">Дополнительные ожидаемые голы и очки у каждого игрока клуба</div></div>
          ${detail ? `<div class="row"><span class="badge badge-grey">кф. ${detail.odds === null ? '—' : N(detail.odds, 2)}</span>
            ${oddsChip(detail.attack_mult)} ${oddsChip(detail.defence_mult, true)}</div>` : ''}</div>
        ${detail ? `<div class="stat-grid" style="margin-bottom:16px">
          <div class="stat-box"><span>xG команды за матч</span><strong>${N(detail.team_xg, 2)}</strong></div>
          <div class="stat-box"><span>Доп. голов</span><strong class="${UI.cls(detail.delta_goals)}">${S(detail.delta_goals, 2)}</strong></div>
          <div class="stat-box"><span>Доп. ассистов</span><strong class="${UI.cls(detail.delta_assists)}">${S(detail.delta_assists, 2)}</strong></div>
          <div class="stat-box"><span>Итого очков клубу</span><strong class="${UI.cls(detail.total_extra_points)}">${S(detail.total_extra_points, 1)}</strong></div>
        </div>` : ''}
        <div class="table-wrap"><table><thead><tr>
          <th>Игрок</th><th>Поз</th><th>Готовность</th><th>Доля доп. голов</th>
          <th class="num">Δ голов</th><th class="num">Δ очков</th>
        </tr></thead><tbody>${detailRows}</tbody></table></div>
        <div class="callout" style="margin-top:14px">${UI.icon('info', 17)}<div>
          Доля считается как <b>xG/90 × вероятность выйти на поле</b>, сглаженная параметром «концентрация».
          Защитники и вратари дополнительно получают бонус за выросшую вероятность сухого матча.
          Поправка полностью входит в прогноз <b>следующего тура</b> и с весом ${N(state.settings.odds_future_weight ?? 0.2, 2)} — в прогноз дистанции.
        </div></div>
      </div>`;
  }

  function refreshOddsState() {
    return (async () => {
      await loadBootstrap();
      await loadOdds();
      render();
    })();
  }

  async function saveOddsPatch(patch, message) {
    try {
      await api.saveSettings(patch);
      state.result = null; state.lineup = null; state.quick = null; state.compare = null;
      await refreshOddsState();
      computeDashboard();
      if (message) UI.toast(message);
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  // -------------------------------------------------------------------- data
  function renderData() {
    const snaps = state.snapshots;
    const d = state.diff || (state.uploadResult && state.uploadResult.diff);
    const warnings = (state.data.snapshot || {}).warnings || [];
    const activeId = (state.data.snapshot || {}).id;
    return `<div class="split">
      <div class="card">
        <div class="card-head"><div><h2>Загрузить обновлённую статистику</h2><div class="sub">Тот же формат CSV, что и в первом файле. Новая загрузка становится активной автоматически.</div></div>
          <span class="badge badge-green">${snaps.length} загрузок</span></div>
        <div class="dropzone" id="dropzone" data-act="upload-open">
          <div class="dz-icon">${UI.icon('upload', 22)}</div>
          <div class="dz-title">Перетащите CSV сюда или нажмите для выбора</div>
          <div class="dz-sub">Поддерживаются экспорты FPL: player_id, player_name, club_name, position_name, now_cost и статистика</div>
        </div>
        ${state.uploadResult ? `<div class="alert alert-success" style="margin-top:14px"><b>Файл загружен.</b> Игроков: ${state.uploadResult.players.length}. ${(state.uploadResult.warnings || []).join(' ')}</div>` : ''}
        <div class="section-title">История загрузок</div>
        <div class="table-wrap"><table><thead><tr><th>Файл</th><th>Данные от</th><th>Загружен</th><th class="num">Игроков</th><th></th></tr></thead><tbody>
          ${snaps.map(s => `<tr>
            <td><span class="pname">${E(s.filename)}</span> ${s.id === activeId ? '<span class="badge badge-green">активная</span>' : ''}</td>
            <td class="pclub">${E((s.extracted_at || '—').slice(0, 16).replace('T', ' '))}</td>
            <td class="pclub">${E(s.uploaded_at.slice(0, 16).replace('T', ' '))}</td>
            <td class="num">${s.player_count}</td>
            <td><div class="row" style="justify-content:flex-end">
              ${s.id === activeId ? '' : `<button class="btn btn-sm btn-ghost" data-act="snap-activate" data-id="${s.id}">Активировать</button>`}
              <button class="icon-btn" style="width:26px;height:26px" data-act="snap-delete" data-id="${s.id}" title="Удалить">${UI.icon('trash', 13)}</button>
            </div></td></tr>`).join('')}
        </tbody></table></div>
        ${warnings.length ? `<div class="section-title">Замечания к активному файлу</div><div class="alert alert-warn">${warnings.map(E).join('<br/>')}</div>` : ''}
      </div>
      <div>
        <div class="card">
          <div class="card-head"><div><h2>Что изменилось за неделю</h2><div class="sub">Сравнение двух последних загрузок</div></div>
            ${snaps.length > 1 ? `<select data-change="diff-select" style="width:100%">${diffOptions(snaps)}</select>` : ''}</div>
          ${d ? diffBody(d) : '<div class="empty-state">Загрузите второй файл, чтобы увидеть динамику цен, формы и очков.</div>'}
        </div>
        <div class="card" style="margin-top:16px">
          <div class="card-head"><h3>Схема данных</h3></div>
          <div class="small muted">Обязательные колонки: <code>player_id, player_name, club_name, position_name, now_cost</code>.<br/>
          Остальные ${Math.max(0, ((state.data.snapshot || {}).columns || []).length - 5)} колонок необязательны — при отсутствии модель использует доступные метрики и предупредит вас.</div>
          <div class="divider"></div>
          <div class="stat-grid">
            <div class="stat-box"><span>Колонок</span><strong>${((state.data.snapshot || {}).columns || []).length}</strong></div>
            <div class="stat-box"><span>Клубов</span><strong>${state.clubs.length}</strong></div>
            <div class="stat-box"><span>Туров</span><strong>${state.modelMeta.games_played || '—'}</strong></div>
          </div>
        </div>
      </div>
    </div>`;
  }

  function diffOptions(snaps) {
    if (snaps.length < 2) return '';
    return `<option value="${snaps[1].id}|${snaps[0].id}">${E(snaps[1].filename)} → ${E(snaps[0].filename)}</option>` +
      snaps.slice(2).map(s => `<option value="${s.id}|${snaps[0].id}">${E(s.filename)} → ${E(snaps[0].filename)}</option>`).join('');
  }

  function diffBody(d) {
    const list = (items, field, unit = '') => items.slice(0, 6).map((p, i) => `
      <div class="list-item" style="cursor:pointer" data-act="player-open" data-id="${p.player_id}">
        <div class="rank">${i + 1}</div>${UI.avatar(p.position || 'MID')}
        <div class="grow" style="min-width:0"><div class="li-name">${E(p.name)}</div><div class="li-sub">${E(p.club || '')} · ${M(p.now_cost)}</div></div>
        <div class="li-value ${UI.cls(p[field])}">${S(p[field], 2)}${unit}</div>
      </div>`).join('') || '<div class="empty-state tiny">Нет изменений</div>';
    return `<div class="row spread tiny muted" style="margin-bottom:8px"><span>Подорожали</span><span>Подешевели</span></div>
      <div class="grid grid-2" style="gap:10px"><div>${list(d.price_up, 'price', 'm')}</div><div>${list(d.price_down, 'price', 'm')}</div></div>
      <div class="divider"></div>
      <div class="row spread tiny muted" style="margin-bottom:8px"><span>Форма выросла</span><span>Приток трансферов</span></div>
      <div class="grid grid-2" style="gap:10px"><div>${list(d.form_up, 'form')}</div><div>${list(d.net_transfers, 'transfers_in')}</div></div>
      ${d.news_changes && d.news_changes.length ? `<div class="section-title">Новости по игрокам</div>
        ${d.news_changes.slice(0, 6).map(n => `<div class="list-item"><div class="grow"><div class="li-name">${E(n.name)}</div>
          <div class="li-sub">${E(String(n.old_news).slice(0, 42))} → ${E(String(n.new_news).slice(0, 42))}</div></div></div>`).join('')}` : ''}
      ${d.arrivals.length || d.departures.length ? `<div class="section-title">Новые и ушедшие</div>
        <div class="small muted">Новых: ${d.arrivals.length} · ушло из выгрузки: ${d.departures.length}</div>` : ''}`;
  }

  async function handleUpload(file) {
    if (!file) return;
    UI.toast(`Загружаем ${file.name}…`);
    try {
      const res = await api.upload(file);
      state.uploadResult = res;
      await loadBootstrap(true);
      state.uploadResult = res;
      state.result = null; state.lineup = null; state.quick = null; state.compare = null;
      if (res.diff) state.diff = res.diff;
      navigate('data');
      computeDashboard();
      UI.toast(`Загружено игроков: ${res.players.length}. Рекомендации пересчитаны.`);
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  // ---------------------------------------------------------------- settings
  function renderSettings() {
    const s = state.settings;
    const ranges = (state.data.defaults || {}).setting_ranges || {};
    const slider = (key, label, hint = '', step = 0.05) => {
      const r = ranges[key] || [0, 1];
      return `<label class="field">${E(label)} <span class="tiny muted">${E(hint)}</span>
        <div class="range-row"><input type="range" min="${r[0]}" max="${r[1]}" step="${step}" value="${s[key]}" data-change="setting" data-key="${key}"/>
        <input type="number" min="${r[0]}" max="${r[1]}" step="${step}" value="${s[key]}" data-number="${key}" readonly/></div></label>`;
    };
    const number = (key, label, step = 1) => `<label class="field">${E(label)}<input type="number" step="${step}" value="${s[key]}" data-change="setting-num" data-key="${key}"/></label>`;
    const fdr = state.clubs.map(club => {
      const value = Number((s.fdr || {})[club] || 3);
      return `<div class="fdr-item"><div class="grow">${E(club)}</div><div class="fdr-seg">
        ${[1, 2, 3, 4, 5].map(v => `<button class="${value === v ? 'active' : ''}" data-act="fdr-set" data-club="${E(club)}" data-value="${v}">${v}</button>`).join('')}
      </div></div>`;
    }).join('');

    return `<div class="split">
      <div>
        <div class="card">
          <div class="card-head"><div><h2>Модель прогноза: следующий тур</h2><div class="sub">Веса нормализуются до суммы 1. Изменения сразу влияют на рекомендации.</div></div>
            <span class="badge badge-purple">${N(s.w_model, 2)} / ${N(s.w_form, 2)} / ${N(s.w_season, 2)}</span></div>
          <div class="grid grid-2" style="gap:18px">
            ${slider('w_model', 'Статистическая модель (xG/xA/xGC)', 'сильнее — вера в ожидаемые метрики')}
            ${slider('w_form', 'Форма FPL', 'сильнее — реакция на последние матчи')}
            ${slider('w_season', 'Очки за тур в сезоне', 'сильнее — стабильность по дистанции')}
            ${slider('shrink_next', 'Сглаживание малой выборки', 'выше — меньше доверия игрокам с малыми минутами', 0.5)}
          </div>
          <div class="section-title">Модель прогноза: дистанция</div>
          <div class="grid grid-2" style="gap:18px">
            ${slider('s_model', 'Статистическая модель', '')}
            ${slider('s_form', 'Форма FPL', '')}
            ${slider('s_season', 'Очки за тур', '')}
            ${slider('shrink_season', 'Сглаживание на дистанции', '', 0.5)}
          </div>
        </div>
        <div class="card" style="margin-top:16px">
          <div class="card-head"><div><h2>Корректировки</h2><div class="sub">Рынок, риск и скамейка</div></div></div>
          <div class="grid grid-2" style="gap:18px">
            ${slider('fdr_strength', 'Влияние сложности календаря (FDR)', '0 — не учитывать, 2 — усилить', 0.1)}
            ${slider('market_weight', 'Сигнал рынка (transfers in)', 'толпа часто знает о травмах и форме', 0.05)}
            ${slider('differential_bias', 'Тяга к дифференциалам', '>0 — бонус игрокам с низким владением', 0.1)}
            ${slider('rotation_penalty', 'Штраф за риск ротации', 'наказывает игроков с 50% шансом выйти', 0.1)}
            ${slider('bench_weight', 'Вес очков скамейки', 'вероятность автозамены в расчёте', 0.02)}
            ${slider('discount', 'Дисконтирование будущих туров', '0.9 — каждый следующий тур чуть менее важен', 0.05)}
          </div>
        </div>
      </div>
      <div>
        <div class="card">
          <div class="card-head"><div><h2>Коэффициенты из ставок</h2><div class="sub">Следующий матч · влияние на прогноз</div></div>
            <span class="badge badge-green">${Object.keys(s.odds || {}).length}/${state.clubs.length}</span></div>
          <div class="small muted" style="line-height:1.6">Один коэффициент на клуб превращается в множители атаки и xGC, а дополнительные голы распределяются по игрокам по доле xG/xA. Значения вводятся на отдельной вкладке.</div>
          <label class="field" style="margin-top:12px">Тип коэффициента
            <div class="pill-group">
              <button class="pill accent ${s.odds_mode === 'win' ? 'active' : ''}" data-act="odds-mode" data-value="win">Ставки 1X2</button>
              <button class="pill accent ${s.odds_mode === 'direct' ? 'active' : ''}" data-act="odds-mode" data-value="direct">Множитель атаки</button>
            </div></label>
          <div class="divider"></div>
          <div class="grid grid-2" style="gap:14px">
            ${slider('odds_strength', 'Сила коэффициентов', '0 — выключить, 2 — удвоить', 0.05)}
            ${slider('odds_defence_weight', 'Влияние на оборону', 'насколько меняется xGC', 0.05)}
            ${slider('odds_concentration', 'Концентрация на звёздах', '1 — строго по доле xG/xA', 0.05)}
            ${slider('odds_future_weight', 'Вес в дистанции', 'доля следующего матча в long-term', 0.05)}
          </div>
          <button class="btn btn-primary btn-sm" style="margin-top:14px;width:100%" data-act="goto" data-page="odds">
            ${UI.icon('target', 14)} Открыть таблицу коэффициентов</button>
        </div>
        <div class="card" style="margin-top:16px">
          <div class="card-head"><h2>Правила менеджера</h2></div>
          <div class="grid grid-2" style="gap:14px">
            ${number('hit_cost', 'Штраф за трансфер', 1)}
            ${number('max_transfers', 'Макс. трансферов', 1)}
            ${number('wildcard_budget', 'Бюджет с нуля, m', 0.5)}
            ${number('max_per_club', 'Лимит из клуба', 1)}
          </div>
          <div class="divider"></div>
          <label class="field">Горизонт по умолчанию
            <select data-change="setting-str" data-key="horizon">${(state.data.horizons || []).map(h => `<option value="${h.code}" ${s.horizon === h.code ? 'selected' : ''}>${E(h.label)}</option>`).join('')}</select>
          </label>
          <div class="row wrap" style="margin-top:16px">
            <button class="btn btn-primary" data-act="settings-reset">Сбросить настройки</button>
          </div>
        </div>
        <div class="card" style="margin-top:16px">
          <div class="card-head"><div><h2>Сложность будущих туров (FDR)</h2><div class="sub">1 — лёгкие матчи, 5 — сложные. Грубая оценка календаря; коэффициенты из ставок задаются отдельно и точнее для следующего тура.</div></div></div>
          <div class="fdr-grid">${fdr}</div>
        </div>
        <div class="card" style="margin-top:16px">
          <div class="card-head"><h3>Как работает оптимизатор</h3></div>
          <div class="formula">
            <b>Прогноз игрока</b><br/>
            <code>EP = w₁·модель + w₂·форма + w₃·очки/тур</code><br/>
            Модель = правила FPL, применённые к ожидаемым голам, ассистам, сухим матчам, сейвам, бонусам и оборонительному вкладу. Учитываются травмы из <code>news</code>, доля стартов и сложность календаря.<br/><br/>
            <b>Что максимизирует решатель</b><br/>
            <code>Σ EP(11 основы) + EP(капитана) + вес·EP(скамейки) − 4·(платные трансферы)</code><br/>
            при ограничениях: 2 ВР / 5 ЗЩ / 5 ПЗ / 3 НП, 11 в основе, ≤3 из клуба, бюджет = банк + стоимость проданных игроков, лимит трансферов.<br/><br/>
            <b>Горизонт.</b> Для «следующий тур» штраф −4 сравнивается с приростом за один тур; для «дистанции» прогноз умножается на приведённое число туров (дисконт ${N(s.discount, 2)}), поэтому трансферы окупаются чаще.<br/><br/>
            <b>Ставки.</b> Коэффициент клуба → вероятность победы → множители атаки и xGC. Дополнительные голы и ассисты делятся между игроками по их доле xG/xA и готовности выйти на поле. Поправка целиком входит в прогноз следующего тура и с весом ${N(s.odds_future_weight, 2)} — в дистанцию.
          </div>
        </div>
      </div>
    </div>`;
  }

  let settingsTimer = null;
  function queueSettings(patch) {
    Object.assign(state.settings, patch);
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(async () => {
      try {
        await api.saveSettings(patch);
        state.result = null; state.lineup = null; state.quick = null; state.compare = null;
        // Model weights change every player's projection: refresh the whole dataset.
        await loadBootstrap();
        await computeDashboard();
        UI.toast('Настройки сохранены, прогноз пересчитан');
      } catch (err) { UI.toast(err.message, 'err'); }
    }, 450);
  }

  // ------------------------------------------------------------------ helpers
  function showModelInfo() {
    UI.modal({
      title: 'Как формируются рекомендации', wide: true,
      subtitle: 'Прозрачная модель + точный решатель',
      body: `<div class="grid grid-2" style="gap:16px">
        <div class="card"><div class="card-head"><h3>1. Прогноз очков</h3></div>
          <div class="small muted" style="line-height:1.75">
          Для каждого игрока мы восстанавливаем ожидаемые очки по правилам FPL: голы из <b>xG/90</b>, ассисты из <b>xA/90</b>, сухие матчи как <b>exp(−xGC/90)</b>, плюс сейвы, бонусы, defensive contribution, стандарты и штрафы за карточки.<br/><br/>
          Затем смешиваем с <b>формой</b> и <b>очками за тур</b>, сглаживаем игроков с малым числом минут и учитываем вероятность выйти на поле (травмы из <code>news</code>, доля стартов).<br/><br/>
          Сложность календаря (FDR) меняет атакующий множитель и вероятность сухого матча.</div></div>
        <div class="card"><div class="card-head"><h3>2. Оптимизация</h3></div>
          <div class="small muted" style="line-height:1.75">
          Решатель <b>HiGHS (MILP)</b> выбирает 15 игроков, 11 в основе и капитана, максимизируя суммарный прогноз за вычетом штрафов за трансферы.<br/><br/>
          Ограничения: позиции 2/5/5/3, схема от 3-4-3 до 5-4-1, не более ${state.settings.max_per_club || 3} игроков из клуба, бюджет с учётом цены продажи, лимит трансферов и список «не продавать».<br/><br/>
          Отдельно считается <b>baseline</b> — лучший стартовый состав без трансферов, чтобы показать честный прирост рекомендации.</div></div>
      </div>
      <div class="card" style="margin-top:16px"><div class="card-head"><h3>3. Коэффициенты из ставок</h3></div>
        <div class="small muted" style="line-height:1.75">
        Вы вводите один коэффициент на клуб (десятичный коэффициент на победу в следующем матче, например <b>1.85</b>). Он переводится в вероятность победы и в два множителя: <b>атаки</b> (ожидаемые голы и ассисты) и <b>xGC</b> (пропущенные голы → вероятность сухого матча).<br/><br/>
        Дополнительные голы команды не прибавляются всем поровну: они <b>распределяются между игроками</b> пропорционально <code>xG/90 × вероятность выйти на поле</code>, ассисты — по доле <code>xA/90</code>. Параметр «концентрация» управляет тем, насколько сильнее бонус у звёзд по сравнению с запасными. Защитники и вратари дополнительно получают прирост от выросшей вероятности сухого матча.<br/><br/>
        Поправка полностью входит в прогноз следующего тура и с весом <b>${N(state.settings.odds_future_weight ?? 0.2, 2)}</b> — в прогноз дистанции, потому что coefficients известны только для ближайшего матча.</div></div>
      <div class="callout" style="margin-top:16px">${UI.icon('info', 18)}<div><b>Важно.</b> В CSV нет календаря матчей, поэтому сложность соперников нужно добавлять вручную — теперь через коэффициенты на вкладке «Коэффициенты». Также нет цен покупки ваших игроков — по умолчанию цена продажи равна текущей; её можно задать в <code>purchase_prices</code> через API для точного расчёта прибыли.</div></div>`,
    });
  }

  function toggleListSetting(key, id) {
    const list = (state.settings[key] || []).map(Number);
    const idx = list.indexOf(Number(id));
    if (idx >= 0) list.splice(idx, 1); else list.push(Number(id));
    queueSettings({ [key]: list });
    UI.toast(idx >= 0 ? 'Игрок возвращён в выбор' : key === 'locked' ? 'Игрок защищён от продажи' : 'Игрок исключён из подбора');
    if (key === 'locked' || key === 'banned') { state.result = null; render(); }
  }

  // ------------------------------------------------------------------- events
  function bind() {
    document.getElementById('nav').addEventListener('click', e => {
      const btn = e.target.closest('.nav-item');
      if (btn) navigate(btn.dataset.page);
    });
    document.getElementById('menu-toggle').addEventListener('click', () => {
      setDrawer(!document.getElementById('sidebar').classList.contains('open'));
    });
    const sidebarClose = document.getElementById('sidebar-close');
    if (sidebarClose) sidebarClose.addEventListener('click', () => setDrawer(false));
    const scrim = document.getElementById('sidebar-scrim');
    if (scrim) scrim.addEventListener('click', () => setDrawer(false));
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') setDrawer(false);
    });

    const bottomNav = document.getElementById('bottom-nav');
    if (bottomNav) {
      bottomNav.addEventListener('click', e => {
        const item = e.target.closest('.bottom-item');
        if (!item) return;
        if (item.dataset.page) navigate(item.dataset.page);
      });
    }
    const bottomMenu = document.getElementById('bottom-menu');
    if (bottomMenu) bottomMenu.addEventListener('click', () => setDrawer(true));

    setupInstallPrompt();
    registerServiceWorker();

    document.getElementById('top-upload').addEventListener('click', () => document.getElementById('global-file').click());
    document.getElementById('profile-chip').addEventListener('click', openProfileSwitcher);
    const profileFile = document.getElementById('profile-file');
    if (profileFile) profileFile.addEventListener('change', e => {
      importProfileFile(e.target.files[0]);
      e.target.value = '';
    });
    document.addEventListener('click', e => {
      const dz = e.target.closest('#profile-dropzone');
      if (dz) document.getElementById('profile-file').click();
    });
    document.addEventListener('dragover', e => {
      const dz = e.target.closest('#profile-dropzone');
      if (dz) { e.preventDefault(); dz.classList.add('drag'); }
    });
    document.addEventListener('dragleave', e => {
      const dz = e.target.closest('#profile-dropzone');
      if (dz) dz.classList.remove('drag');
    });
    document.addEventListener('drop', e => {
      const dz = e.target.closest('#profile-dropzone');
      if (!dz) return;
      e.preventDefault();
      dz.classList.remove('drag');
      importProfileFile(e.dataTransfer.files[0]);
    });
    const fileInput = document.getElementById('global-file');
    fileInput.addEventListener('change', e => { handleUpload(e.target.files[0]); e.target.value = ''; });
    document.addEventListener('dragover', e => { if (e.target.closest('#dropzone')) { e.preventDefault(); e.target.closest('#dropzone').classList.add('drag'); } });
    document.addEventListener('dragleave', e => { const dz = e.target.closest('#dropzone'); if (dz) dz.classList.remove('drag'); });
    document.addEventListener('drop', e => {
      const dz = e.target.closest('#dropzone');
      if (!dz) return;
      e.preventDefault(); dz.classList.remove('drag');
      const file = e.dataTransfer.files[0];
      handleUpload(file);
    });
    document.addEventListener('click', clickHandler);
    document.addEventListener('change', changeHandler);
    document.addEventListener('input', inputHandler);
  }

  async function clickHandler(e) {
    const tile = e.target.closest('[data-player-tile]');
    if (tile && !e.target.closest('[data-act]')) { openPlayer(tile.dataset.playerTile); return; }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = Number(btn.dataset.id);
    const value = btn.dataset.value;
    switch (act) {
      case 'goto': navigate(btn.dataset.page); break;
      case 'upload-open': document.getElementById('global-file').click(); break;
      case 'run-optimize': await runOptimize(); break;
      case 'opt-mode': state.opt.mode = value; state.result = null; state.compare = null; render(); break;
      case 'opt-horizon': state.opt.horizon = value; state.result = null; state.compare = null; render(); break;
      case 'compare-horizons': await compareHorizons(); break;
      case 'hide-compare': state.compare = null; render(); break;
      case 'model-info': showModelInfo(); break;
      case 'apply-result': applyResult(); break;
      case 'export-result': exportResult(); break;
      case 'copy-result': copyResult(); break;
      case 'player-open': openPlayer(id); break;
      case 'sort': {
        const col = btn.dataset.col;
        if (state.filters.sort === col) state.filters.dir *= -1;
        else { state.filters.sort = col; state.filters.dir = -1; }
        state.filters.page = 1; render(); break;
      }
      case 'filter-pos': state.filters.position = value; state.filters.page = 1; render(); break;
      case 'page': state.filters.page = Math.max(1, Number(value)); render(); break;
      case 'toggle-squad': toggleSquadPlayer(id); break;
      case 'add-to-squad': toggleSquadPlayer(id, true); UI.closeModal(); break;
      case 'remove-from-squad': toggleSquadPlayer(id, false); break;
      case 'slot-add': openSlotPicker(btn.dataset.pos); break;
      case 'set-captain': saveSquadPatch({ captain_id: id, is_demo: false }); break;
      case 'set-vice': saveSquadPatch({ vice_id: id, is_demo: false }); break;
      case 'toggle-lock': toggleListSetting('locked', id); break;
      case 'toggle-ban': toggleListSetting('banned', id); break;
      case 'squad-save': saveSquadPatch({}); break;
      case 'squad-clear': UI.confirmDialog('Очистить состав?', 'Все 15 игроков будут удалены. Рекомендации переключатся в режим сборки с нуля.', () => saveSquadPatch({ player_ids: [], captain_id: null, vice_id: null, is_demo: false }), 'Очистить'); break;
      case 'squad-demo': await demoSquad(); break;
      case 'dismiss-demo': saveSquadPatch({ is_demo: false }); break;
      case 'settings-reset': await resetSettings(); break;
      case 'fdr-set': {
        const fdr = { ...(state.settings.fdr || {}), [btn.dataset.club]: Number(value) };
        queueSettings({ fdr }); render(); break;
      }
      case 'odds-mode': {
        if (value === state.oddsMode) break;
        state.oddsMode = value;
        await saveOddsPatch({ odds_mode: value }, value === 'win'
          ? 'Режим: десятичные коэффициенты. Значения пересчитаны.'
          : 'Режим: готовые множители. Значения пересчитаны.');
        break;
      }
      case 'odds-club': state.oddsExpand = btn.dataset.club; render(); break;
      case 'profile-switch': await switchProfile(btn.dataset.id); break;
      case 'profile-create': await createProfileFromForm(true); break;
      case 'profile-create-open': UI.closeModal(); navigate('profiles'); break;
      case 'profile-manage': UI.closeModal(); navigate('profiles'); break;
      case 'profile-rename': renameProfileDialog(btn.dataset.id); break;
      case 'profile-rename-save': {
        const input = document.getElementById('rename-profile-input');
        const newName = input ? input.value.trim() : '';
        if (!newName) { UI.toast('Название не может быть пустым', 'err'); break; }
        try {
          const res = await api.renameProfile(btn.dataset.id, newName);
          state.profiles = res.profiles;
          state.activeProfile = res.active;
          UI.closeModal();
          updateChrome();
          render();
          UI.toast('Профиль переименован');
        } catch (err) { UI.toast(err.message, 'err'); }
        break;
      }
      case 'profile-duplicate': {
        const source = (state.profiles || []).find(p => Number(p.id) === Number(btn.dataset.id));
        try {
          const res = await api.createProfile({
            name: `${source ? source.name : 'Профиль'} (копия)`,
            copy_from: Number(btn.dataset.id),
            activate: false,
          });
          state.profiles = res.profiles;
          render();
          UI.toast('Создана копия профиля');
        } catch (err) { UI.toast(err.message, 'err'); }
        break;
      }
      case 'profile-delete': {
        const target = (state.profiles || []).find(p => Number(p.id) === Number(btn.dataset.id));
        UI.confirmDialog('Удалить профиль?',
          `Профиль «${target ? target.name : ''}» будет удалён вместе с составом, настройками и отметками о чипах. Данные игроков останутся.`,
          async () => {
            try {
              const wasActive = target && target.active;
              const res = await api.deleteProfile(btn.dataset.id);
              state.profiles = res.profiles;
              if (wasActive) await afterProfileChange('Профиль удалён, переключились на другой');
              else { render(); UI.toast('Профиль удалён'); }
            } catch (err) { UI.toast(err.message, 'err'); }
          }, 'Удалить');
        break;
      }
      case 'profile-export': await exportProfileToFile(Number(btn.dataset.id)); break;
      case 'profile-backup-all': await exportAllProfiles(); break;
      case 'profile-import-open': document.getElementById('profile-file').click(); break;
      case 'chip-half': state.chipPeriod = Number(value); render(); break;
      case 'chip-use':
        await setChip(btn.dataset.chip, Number(btn.dataset.period), 'used'); break;
      case 'chip-plan':
        await setChip(btn.dataset.chip, Number(btn.dataset.period), 'planned'); break;
      case 'chip-available':
        await setChip(btn.dataset.chip, Number(btn.dataset.period), 'available'); break;
      case 'chips-refresh': await loadChips(true); UI.toast('Готовность чипов пересчитана'); break;
      case 'chips-reset':
        UI.confirmDialog('Сбросить отметки о чипах?',
          'Все чипы снова станут доступными. Использование в этом сезоне не сохранится.',
          async () => {
            try {
              state.chips = await api.resetChips();
              await loadBootstrap();
              render();
              UI.toast('Отметки о чипах сброшены');
            } catch (err) { UI.toast(err.message, 'err'); }
          }, 'Сбросить');
        break;
      case 'odds-template':
        state.oddsDraft = oddsTemplate();
        state.oddsErrors = [];
        render();
        UI.toast('Шаблон вставлен — замените значения на свои');
        break;
      case 'odds-apply': {
        const area = document.getElementById('odds-draft');
        const text = state.oddsDraft || (area ? area.value : '');
        try {
          const res = await api.oddsBulk(text, state.oddsMode, btn.dataset.replace === '1');
          state.oddsErrors = res.errors || [];
          state.oddsMode = res.mode;
          if (!res.errors.length) state.oddsDraft = '';
          state.result = null; state.lineup = null; state.quick = null; state.compare = null;
          await refreshOddsState();
          computeDashboard();
          UI.toast(`Применено: ${res.matched.length} клубов${res.errors.length ? ` · ошибок: ${res.errors.length}` : ''}. Прогноз пересчитан.`,
            res.errors.length ? 'err' : 'ok');
        } catch (err) { UI.toast(err.message, 'err'); }
        break;
      }
      case 'odds-clear': UI.confirmDialog('Очистить коэффициенты?',
        'Все введённые коэффициенты будут удалены, прогноз вернётся к нейтральному календарю.',
        async () => {
          state.oddsDraft = ''; state.oddsErrors = []; state.oddsExpand = null;
          await saveOddsPatch({ odds: {} }, 'Коэффициенты очищены');
        }, 'Очистить'); break;
      case 'snap-activate': await activateSnapshot(id); break;
      case 'snap-delete': UI.confirmDialog('Удалить загрузку?', 'История этой версии данных будет удалена без возможности восстановления.', async () => {
        try { await api.removeSnapshot(id); await loadBootstrap(true); state.compare = null; UI.toast('Загрузка удалена'); }
        catch (err) { UI.toast(err.message, 'err'); }
      }, 'Удалить'); break;
    }
  }

  function changeHandler(e) {
    const el = e.target;
    const kind = el.dataset.change;
    if (!kind) return;
    switch (kind) {
      case 'ep-field': state.filters.epField = el.value; render(); break;
      case 'club': state.filters.club = el.value; state.filters.page = 1; render(); break;
      case 'min-minutes': state.filters.minMinutes = Number(el.value); state.filters.page = 1; render(); break;
      case 'only-fit': state.filters.onlyFit = el.checked; state.filters.page = 1; render(); break;
      case 'squad-bank': saveSquadPatch({ bank: Math.max(0, Number(el.value) || 0), is_demo: false }, { silent: true }); break;
      case 'squad-ft': saveSquadPatch({ free_transfers: Math.max(0, Math.min(5, Number(el.value) || 0)), is_demo: false }, { silent: true }); break;
      case 'setting': queueSettings({ [el.dataset.key]: Number(el.value) }); break;
      case 'setting-num': queueSettings({ [el.dataset.key]: Number(el.value) }); break;
      case 'setting-str': queueSettings({ [el.dataset.key]: el.value }); break;
      case 'odds-input': {
        const club = el.dataset.club;
        const odds = { ...(state.settings.odds || {}) };
        if (el.value === '') delete odds[club];
        else odds[club] = Number(el.value);
        saveOddsPatch({ odds }, 'Коэффициент сохранён — прогноз пересчитан');
        break;
      }
      case 'next-gw': {
        const gw = Math.max(0, Math.min(38, Math.round(Number(el.value) || 0)));
        (async () => {
          try {
            await api.saveSettings({ next_gameweek: gw });
            await loadBootstrap();
            await loadChips(true);
            UI.toast(gw ? `Следующий тур: GW${gw}` : 'Тур определяется автоматически');
          } catch (err) { UI.toast(err.message, 'err'); }
        })();
        break;
      }
      case 'diff-select': {
        const [from, to] = el.value.split('|').map(Number);
        api.diff(from, to).then(d => { state.diff = d; render(); }).catch(err => UI.toast(err.message, 'err'));
        break;
      }
    }
  }

  let searchTimer = null;
  function inputHandler(e) {
    const el = e.target;
    if (el.dataset.input === 'odds-draft') {
      state.oddsDraft = el.value;
      return;
    }
    if (el.type === 'range' && el.dataset.change === 'setting') {
      const num = document.querySelector(`[data-number="${el.dataset.key}"]`);
      if (num) num.value = el.value;
      return;
    }
    if (el.id === 'player-search') {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.filters.search = el.value;
        state.filters.page = 1;
        render();
        const input = document.getElementById('player-search');
        if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      }, 260);
    }
  }

  function toggleSquadPlayer(id, forceAdd) {
    UI.closeModal();
    const ids = (state.squad.player_ids || []).map(Number);
    const idx = ids.indexOf(id);
    if (idx >= 0 && forceAdd !== true) ids.splice(idx, 1);
    else if (idx < 0 && forceAdd !== false) ids.push(id);
    else { render(); return; }
    if (ids.length > 15) { UI.toast('В составе уже 15 игроков', 'err'); return; }
    const patch = { player_ids: ids, is_demo: false };
    if (!ids.includes(Number(state.squad.captain_id))) patch.captain_id = ids[0] || null;
    if (!ids.includes(Number(state.squad.vice_id))) patch.vice_id = ids[1] || null;
    saveSquadPatch(patch, { silent: true });
  }

  async function applyResult() {
    const r = state.result;
    if (!r || r.status !== 'optimal') return;
    UI.confirmDialog('Применить рекомендованный состав?',
      `Будет сохранено 15 игроков, капитан и остаток бюджета ${M(Math.max(0, r.budget_left))}. Свободные трансферы сбросятся до 1 — скорректируйте их в «Мой состав» перед следующим туром.`,
      async () => {
        try {
          await api.applySquad({
            player_ids: r.players.map(p => p.player_id),
            captain_id: r.captain_id, vice_id: r.vice_id,
            bank: Math.max(0, r.budget_left), free_transfers: 1,
          });
          await loadBootstrap(true);
          state.result = null; state.compare = null;
          await computeDashboard();
          UI.toast('Состав обновлён');
          navigate('dashboard');
        } catch (err) { UI.toast(err.message, 'err'); }
      }, 'Применить');
  }

  async function exportResult() {
    if (!state.result) return;
    try {
      const text = await api.exportCsv(state.result.players);
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'fpl_recommendation.csv';
      a.click();
      URL.revokeObjectURL(a.href);
      UI.toast('CSV скачан');
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  function copyResult() {
    if (!state.result) return;
    const text = state.result.players.map(p => `${p.name} (${p.club}, ${p.position}) — ${N(p.cost, 1)}m${p.captain ? ' [K]' : ''}`).join('\n');
    navigator.clipboard.writeText(text).then(() => UI.toast('Список скопирован')).catch(() => UI.toast('Не удалось скопировать', 'err'));
  }

  async function demoSquad() {
    try {
      await api.demoSquad();
      await loadBootstrap(true);
      state.result = null;
      await computeDashboard();
      UI.toast('Демонстрационный состав создан');
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  async function resetSettings() {
    UI.confirmDialog('Сбросить настройки?', 'Все веса модели, FDR и правила вернутся к значениям по умолчанию.', async () => {
      try { await api.resetSettings(); await loadBootstrap(true); state.result = null; await computeDashboard(); UI.toast('Настройки сброшены'); }
      catch (err) { UI.toast(err.message, 'err'); }
    }, 'Сбросить');
  }

  async function activateSnapshot(id) {
    try {
      await api.activate(id);
      await loadBootstrap(true);
      state.result = null; state.compare = null;
      await computeDashboard();
      UI.toast('Активная загрузка изменена');
    } catch (err) { UI.toast(err.message, 'err'); }
  }

  // ------------------------------------------------------------- PWA plumbing
  let installEvent = null;
  const INSTALL_DISMISS_KEY = 'fpl.install.dismissed';

  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function showInstallBanner(on) {
    const banner = document.getElementById('install-banner');
    if (!banner) return;
    banner.classList.toggle('hidden', !on);
    if (on) requestAnimationFrame(() => banner.classList.add('visible'));
    else banner.classList.remove('visible');
  }

  function setupInstallPrompt() {
    if (isStandalone()) return;
    let dismissed = false;
    try { dismissed = localStorage.getItem(INSTALL_DISMISS_KEY) === '1'; } catch (_) { /* ignore */ }

    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    const installBtn = document.getElementById('install-btn');
    const closeBtn = document.getElementById('install-close');

    if (closeBtn) closeBtn.addEventListener('click', () => {
      showInstallBanner(false);
      try { localStorage.setItem(INSTALL_DISMISS_KEY, '1'); } catch (_) { /* ignore */ }
    });

    window.addEventListener('appinstalled', () => {
      showInstallBanner(false);
      UI.toast('FPL Helper установлен на устройство');
    });

    // iOS Safari has no beforeinstallprompt: show a one-time manual hint.
    if (isIOS) {
      if (dismissed) return;
      if (installBtn) {
        installBtn.textContent = 'Как установить';
        installBtn.addEventListener('click', () => {
          showInstallBanner(false);
          UI.modal({
            title: 'Установка на iPhone',
            body: `<div class="small" style="line-height:1.9">1. Нажмите кнопку <b>«Поделиться»</b> в Safari.<br/>2. Выберите <b>«На экран „Домой“»</b>.<br/>3. Подтвердите — иконка FPL Helper появится среди приложений и будет открываться без адресной строки.</div>`,
          });
        });
      }
      // Give the first render a moment before asking to install.
      setTimeout(() => {
        if (!dismissed) showInstallBanner(true);
      }, 2500);
      return;
    }

    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      installEvent = e;
      if (!dismissed) showInstallBanner(true);
    });

    if (installBtn) installBtn.addEventListener('click', async () => {
      if (!installEvent) {
        UI.toast('Откройте меню браузера и выберите «Добавить на главный экран»');
        return;
      }
      showInstallBanner(false);
      installEvent.prompt();
      const choice = await installEvent.userChoice.catch(() => null);
      if (choice && choice.outcome === 'accepted') UI.toast('Приложение установлено');
      installEvent = null;
    });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !navigator.serviceWorker) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(err => console.warn('service worker', err));
    });
  }

  // --------------------------------------------------------------------- init
  let booted = false;
  async function init() {
    if (booted) return;
    booted = true;
    bind();
    UI.hydrateIcons();
    await loadBootstrap();
    await computeDashboard();
    const startPage = pageFromURL();
    if (startPage !== 'dashboard') navigate(startPage);
    else syncHash('dashboard');
    window.addEventListener('popstate', () => navigate(pageFromURL()));
  }
  document.addEventListener('DOMContentLoaded', init);
})();
