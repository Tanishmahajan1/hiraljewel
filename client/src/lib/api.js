// The admin session lives in an HttpOnly cookie set by the API, so page scripts never see the
// token and it cannot be read by injected JavaScript.
const LEGACY_TOKEN_KEY = 'hiral_jewels_admin_token';
try { localStorage.removeItem(LEGACY_TOKEN_KEY); } catch { /* storage unavailable */ }

export const api = {
  async request(path, options = {}) {
    const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) };
    const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const error = new Error(data.message || `Request failed (${response.status})`);
      error.status = response.status;
      error.code = data.code;
      error.data = data;
      throw error;
    }
    return data;
  }
};

export const auth = {
  me: () => api.request('/api/auth/me'),
  login: (username, password) => api.request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => api.request('/api/auth/logout', { method: 'POST' }),
  logoutAll: () => api.request('/api/auth/logout-all', { method: 'POST' }),
  sessions: () => api.request('/api/auth/sessions'),
  revokeSession: id => api.request(`/api/auth/sessions/${id}`, { method: 'DELETE' }),
  changePassword: (currentPassword, newPassword) => api.request('/api/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) })
};
