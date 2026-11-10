/* Small fetch wrapper around the FPL Helper API. */
const api = (() => {
  async function request(path, options = {}) {
    const opts = { ...options };
    if (opts.body && typeof opts.body !== 'string' && !(opts.body instanceof FormData)) {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    let response;
    try {
      response = await fetch(path, opts);
    } catch (err) {
      throw new Error('Нет связи с сервером. Проверьте, что приложение запущено.');
    }
    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('json') ? await response.json() : await response.text();
    if (!response.ok) {
      const message = payload && payload.detail ? payload.detail : (typeof payload === 'string' ? payload : 'Ошибка запроса');
      throw new Error(typeof message === 'string' ? message : JSON.stringify(message));
    }
    return payload;
  }

  return {
    bootstrap: () => request('/api/bootstrap'),
    optimize: (params) => request('/api/optimize', { method: 'POST', body: params }),
    saveSettings: (patch) => request('/api/settings', { method: 'PUT', body: patch }),
    resetSettings: () => request('/api/settings/reset', { method: 'POST' }),
    profiles: () => request('/api/profiles'),
    createProfile: (payload) => request('/api/profiles', { method: 'POST', body: payload }),
    renameProfile: (id, name) => request(`/api/profiles/${id}`, { method: 'PUT', body: { name } }),
    activateProfile: (id) => request(`/api/profiles/${id}/activate`, { method: 'POST' }),
    deleteProfile: (id) => request(`/api/profiles/${id}`, { method: 'DELETE' }),
    exportProfile: (id) => request(`/api/profiles/${id}/export`),
    backup: () => request('/api/backup'),
    importProfile: (payload) => request('/api/profiles/import', { method: 'POST', body: payload }),
    chips: (force = false) => request(`/api/chips${force ? '?force=true' : ''}`),
    setChip: (code, payload) => request(`/api/chips/${code}`, { method: 'PUT', body: payload }),
    resetChips: () => request('/api/chips/reset', { method: 'POST' }),
    getOdds: () => request('/api/odds'),
    oddsBulk: (text, mode, replace) => request('/api/odds/bulk', {
      method: 'POST', body: { text, mode, replace },
    }),
    saveSquad: (squad) => request('/api/squad', { method: 'PUT', body: squad }),
    applySquad: (payload) => request('/api/squad/apply', { method: 'POST', body: payload }),
    demoSquad: () => request('/api/squad/demo', { method: 'POST' }),
    getSquad: () => request('/api/squad'),
    playerDetail: (id) => request(`/api/players/${id}`),
    upload: (file) => {
      const form = new FormData();
      form.append('file', file);
      return request('/api/upload', { method: 'POST', body: form });
    },
    snapshots: () => request('/api/snapshots'),
    activate: (id) => request(`/api/snapshots/${id}/activate`, { method: 'POST' }),
    removeSnapshot: (id) => request(`/api/snapshots/${id}`, { method: 'DELETE' }),
    diff: (from, to) => request(`/api/diff?from_id=${from}&to_id=${to}`),
    exportCsv: (players) => request('/api/export', { method: 'POST', body: { players } }),
  };
})();
