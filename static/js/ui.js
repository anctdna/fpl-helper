/* Shared UI helpers: icons, formatting, pitch, modals, charts. */
const UI = (() => {
  const PATHS = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    spark: '<path d="M12 2l1.9 5.8L20 10l-6.1 2.2L12 18l-1.9-5.8L4 10l6.1-2.2L12 2z"/><path d="M19 17l.7 2.1 2.1.7-2.1.7L19 23l-.7-2.1-2.1-.7 2.1-.7L19 17z"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1.2"/><circle cx="3.5" cy="12" r="1.2"/><circle cx="3.5" cy="18" r="1.2"/>',
    users: '<circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c0-3.4 2.9-5.5 6.5-5.5s6.5 2.1 6.5 5.5"/><path d="M16 5.2a3.2 3.2 0 010 6.1M18 14.8c2.1.7 3.5 2.5 3.5 5.2"/>',
    upload: '<path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 005.5 20h13a1.5 1.5 0 001.5-1.5V15"/>',
    sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    close: '<path d="M5 5l14 14M19 5L5 19"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    check: '<path d="M4 12l5 5L20 6"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    download: '<path d="M12 4v11m0 0l-4-4m4 4l4-4M4 18v2h16v-2"/>',
    refresh: '<path d="M20 11a8 8 0 10-2.3 6.3M20 5v6h-6"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    arrow: '<path d="M4 12h15m0 0l-5-5m5 5l-5 5"/>',
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.4"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    wallet: '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 10h18M16 14h2"/>',
    lock: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/>',
    chart: '<path d="M4 19V5M4 19h16M8 16v-4M12 16V8M16 16v-6M20 16V4"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/>',
    zap: '<path d="M13 2L4.5 13.5H11l-1 8.5L19 10.5h-6.5L13 2z"/>',
    trophy: '<path d="M8 4h8v5a4 4 0 01-8 0V4z"/><path d="M8 5H5v2a3 3 0 003 3M16 5h3v2a3 3 0 01-3 3"/><path d="M12 13v4M9 21h6M10 17h4l1 4H9l1-4z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
    layers: '<path d="M12 3l9 4.5-9 4.5-9-4.5L12 3z"/><path d="M3 12l9 4.5 9-4.5M3 16.5L12 21l9-4.5"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 5.5A1.5 1.5 0 0013.5 4H5.5A1.5 1.5 0 004 5.5v8A1.5 1.5 0 005.5 15"/>',
    user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20.5c0-4 3.4-6.3 7.5-6.3s7.5 2.3 7.5 6.3"/>',
    pencil: '<path d="M16.5 4.5l3 3L8 19H5v-3L16.5 4.5z"/><path d="M14.5 6.5l3 3"/>',
    enter: '<path d="M15 4h3a2 2 0 012 2v12a2 2 0 01-2 2h-3"/><path d="M10 8l4 4-4 4M14 12H3"/>',
  };

  function icon(name, size = 16, color = 'currentColor') {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${PATHS[name] || PATHS.info}</svg>`;
  }
  function hydrateIcons(root = document) {
    root.querySelectorAll('[data-icon]').forEach(el => {
      if (el.dataset.hydrated) return;
      el.innerHTML = icon(el.dataset.icon, 16);
      el.dataset.hydrated = '1';
    });
  }
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function num(value, digits = 1) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toFixed(digits) : '0';
  }
  function money(value) { return `${num(value, 1)}m`; }
  function signed(value, digits = 1) {
    const n = Number(value || 0);
    return `${n > 0 ? '+' : ''}${num(n, digits)}`;
  }
  function cls(value) { return Number(value) > 0 ? 'pos' : Number(value) < 0 ? 'neg' : ''; }
  const POS_SHORT = { GKP: 'ВР', DEF: 'ЗЩ', MID: 'ПЗ', FWD: 'НП' };
  const POS_LABEL = { GKP: 'Вратари', DEF: 'Защитники', MID: 'Полузащитники', FWD: 'Нападающие' };
  const POS_ORDER = ['GKP', 'DEF', 'MID', 'FWD'];
  function posShort(p) { return POS_SHORT[p] || p; }
  function posLabel(p) { return POS_LABEL[p] || p; }
  function shortName(name) {
    if (!name) return '—';
    const raw = String(name).trim().split(/\s+/);
    // Some FPL exports repeat the surname ("João Pedro João Pedro").
    const parts = raw.filter((word, i) => i === 0 || word.toLowerCase() !== raw[i - 1].toLowerCase());
    if (parts.length <= 2) return parts[parts.length - 1].slice(0, 14);
    return parts.slice(-2).join(' ').slice(0, 15);
  }
  function avatar(pos, text) {
    return `<div class="avatar av-${esc(pos)}">${esc(text || posShort(pos))}</div>`;
  }

  function toast(message, type = 'ok') {
    const root = document.getElementById('toast-root');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    root.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 3600);
  }

  function modal({ title, subtitle = '', body = '', wide = false, actions = '', onMount = null, drawer = false }) {
    closeModal();
    const root = document.getElementById('modal-root');
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = drawer
      ? `<div class="drawer" role="dialog" aria-modal="true">
           <div class="modal-head"><div><h2>${title}</h2>${subtitle ? `<p>${subtitle}</p>` : ''}</div><button class="icon-btn" data-close>${icon('close')}</button></div>
           <div class="modal-body">${body}</div>
           ${actions ? `<div class="row wrap" style="margin-top:20px">${actions}</div>` : ''}
         </div>`
      : `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
           <div class="modal-head"><div><h2>${title}</h2>${subtitle ? `<p>${subtitle}</p>` : ''}</div><button class="icon-btn" data-close>${icon('close')}</button></div>
           <div class="modal-body">${body}</div>
           ${actions ? `<div class="row wrap" style="margin-top:20px;justify-content:flex-end">${actions}</div>` : ''}
         </div>`;
    root.appendChild(overlay);
    document.body.classList.add('modal-open');
    overlay.addEventListener('click', e => { if (e.target === overlay || e.target.closest('[data-close]')) closeModal(); });
    document.addEventListener('keydown', escapeHandler);
    if (onMount) onMount(overlay);
    return overlay;
  }
  function escapeHandler(e) { if (e.key === 'Escape') closeModal(); }
  function closeModal() {
    document.getElementById('modal-root').innerHTML = '';
    document.removeEventListener('keydown', escapeHandler);
    document.body.classList.remove('modal-open');
  }
  function confirmDialog(title, message, onConfirm, confirmLabel = 'Подтвердить') {
    const overlay = modal({
      title, body: `<p class="muted" style="font-size:13px;line-height:1.6">${esc(message)}</p>`,
      actions: `<button class="btn btn-ghost" data-close>Отмена</button><button class="btn btn-primary" data-confirm>${esc(confirmLabel)}</button>`,
    });
    overlay.querySelector('[data-confirm]').addEventListener('click', async () => {
      closeModal();
      await onConfirm();
    });
  }

  function tile(p, { clickable = false, compact = false } = {}) {
    const posClass = String(p.position || '').toLowerCase();
    const pins = [
      p.captain ? '<span class="cap-pin">К</span>' : '',
      p.vice ? '<span class="vice-pin">ВК</span>' : '',
      p.is_new ? '<span class="new-pin">NEW</span>' : '',
    ].join('');
    return `<div class="ptile ${posClass} ${p.role === 'bench' ? 'bench' : ''} ${p.captain ? 'captain' : ''} ${p.is_new ? 'is-new' : ''} ${clickable ? 'clickable' : ''}"
      ${clickable ? `data-player-tile="${p.player_id}"` : ''} title="${esc(p.name)} · ${esc(p.club)} · ${money(p.cost)}">
      ${pins}
      <div class="ptile-shirt">${esc(posShort(p.position))}</div>
      <div class="ptile-name">${esc(shortName(p.name))}</div>
      <div class="ptile-meta"><span class="ptile-ep">${num(p.ep, 1)}</span> · ${esc(num(p.cost, 1))}m</div>
    </div>`;
  }

  function pitchHTML(players, options = {}) {
    if (!players || !players.length) return '<div class="empty-state">Нет данных о составе</div>';
    const starters = players.filter(p => p.role === 'starter');
    const bench = players.filter(p => p.role === 'bench');
    const lines = POS_ORDER.map(pos => {
      const group = starters.filter(p => p.position === pos)
        .sort((a, b) => (POS_ORDER.indexOf(a.position) - POS_ORDER.indexOf(b.position)) || (b.ep - a.ep));
      if (!group.length) return '';
      return `<div class="pitch-line">${group.map(p => tile(p, options)).join('')}</div>`;
    }).filter(Boolean).join('');
    const benchSorted = bench.sort((a, b) => POS_ORDER.indexOf(a.position) - POS_ORDER.indexOf(b.position) || b.ep - a.ep);
    return `<div class="pitch">
      <div class="pitch-caption">Стартовый состав ${options.formation ? `· ${esc(options.formation)}` : ''}</div>
      ${lines}
      <div class="pitch-bench"><div class="pitch-caption" style="margin:0 0 10px">Скамейка</div>
        <div class="pitch-line">${benchSorted.map(p => tile(p, options)).join('')}</div>
      </div>
    </div>`;
  }

  function sparkline(values, labels = [], color = '#00e08a') {
    const data = (values || []).map(v => Number(v || 0));
    if (data.length < 2) return '<div class="empty-state tiny">Нужно минимум две загрузки для графика</div>';
    const w = 400, h = 60, pad = 6;
    const min = Math.min(...data), max = Math.max(...data);
    const span = (max - min) || 1;
    const pts = data.map((v, i) => [pad + i * (w - 2 * pad) / (data.length - 1), h - pad - ((v - min) / span) * (h - 2 * pad)]);
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${h - pad} L${pts[0][0].toFixed(1)},${h - pad} Z`;
    const dots = pts.map(p => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.6" fill="${color}"/>`).join('');
    const captions = labels.map((l, i) => `<text x="${pts[i] ? pts[i][0].toFixed(1) : 0}" y="59" font-size="8" fill="#61708c" text-anchor="middle">${esc(String(l).slice(5))}</text>`).join('');
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <defs><linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
      <path d="${area}" fill="url(#sg)"/><path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>${dots}
    </svg><div class="row spread tiny muted">${captions ? '' : ''}<span>${esc(labels[0] || '')}</span><span>${esc(labels[labels.length - 1] || '')}</span></div>`;
  }

  function barRows(items, max) {
    const peak = max || Math.max(1, ...items.map(i => Math.abs(Number(i.value || 0))));
    return items.map(i => {
      const value = Number(i.value || 0);
      const width = Math.min(100, Math.abs(value) / peak * 100);
      return `<div class="bar-row"><span class="muted">${esc(i.label)}</span>
        <div class="bar-track"><div class="bar-fill ${value < 0 ? 'neg' : ''}" style="width:${width}%"></div></div>
        <span class="bar-value">${signed(value, 2)}</span></div>`;
    }).join('');
  }

  return { icon, hydrateIcons, esc, num, money, signed, cls, posShort, posLabel, shortName, avatar,
    toast, modal, closeModal, confirmDialog, tile, pitchHTML, sparkline, barRows, POS_ORDER, POS_SHORT };
})();
