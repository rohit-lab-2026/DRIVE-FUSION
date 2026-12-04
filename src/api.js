// ---------------------------------------------------------------------------
// Auth layer: talks to the real Express server in /server, which stores
// accounts in MongoDB Atlas (see server/db.js) and emails OTPs via Brevo.
// Account data is no longer kept in localStorage — only the logged-in
// session (token + user info) is, same as before.
//
// Exported interface is unchanged: authApi.register/login/verifyOtp/
// forgotPassword/resetPassword, saveSession, clearSession, getCurrentUser —
// so AuthPage.jsx / App.jsx don't need any changes.
// ---------------------------------------------------------------------------

// In production the Express server also serves the built frontend, so the API
// lives on the same origin (empty string). In dev it defaults to localhost.
// Set VITE_API_URL at build time only if the API is hosted somewhere else.
const SERVER_URL = import.meta.env.VITE_API_URL ?? (import.meta.env.PROD ? '' : 'http://localhost:4040');

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// `credentials: 'include'` is required so the session cookie the server sets
// (used to check OTPs) is sent back on the next request, even across ports
// in local dev.
async function apiRequest(path, body) {
  let response;
  try {
    response = await fetch(`${SERVER_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Could not reach the server. Is it running on ' + (SERVER_URL || 'this site') + '?');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.message || 'Request failed.', response.status);
  return data;
}

export const authApi = {
  register({ fullName, email, password }) {
    return apiRequest('/api/register', { fullName, email, password });
  },

  login({ email, password }) {
    return apiRequest('/api/login', { email, password });
  },

  verifyOtp({ email, otp }) {
    return apiRequest('/api/verify-otp', { email, otp });
  },

  forgotPassword({ email }) {
    return apiRequest('/api/forgot-password', { email });
  },

  resetPassword({ email, otp, newPassword }) {
    return apiRequest('/api/reset-password', { email, otp, newPassword });
  },
};

export function saveSession(response) {
  if (response?.token) localStorage.setItem('drivefusion_token', response.token);
  if (response?.user) localStorage.setItem('drivefusion_user', JSON.stringify(response.user));
}

export function clearSession() {
  localStorage.removeItem('drivefusion_token');
  localStorage.removeItem('drivefusion_user');
}

export async function getCurrentUser() {
  const token = localStorage.getItem('drivefusion_token');
  const userRaw = localStorage.getItem('drivefusion_user');
  if (!token || !userRaw) return null;
  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}


// Ask the server whether the saved login is still valid (expired / invalid
// tokens are cleared so the site never shows a stale "logged in" name).
export async function validateSession() {
  const token = localStorage.getItem('drivefusion_token');
  if (!token) return false;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (payload.exp && payload.exp * 1000 < Date.now()) { clearSession(); return false; }
  } catch { clearSession(); return false; }
  try {
    const res = await fetch(`${SERVER_URL}/api/storage`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) { clearSession(); return false; }
  } catch { /* server asleep or offline: keep the session */ }
  return true;
}

// ---------------------------------------------------------------------------
// File storage (dashboard). Every call sends the login token as a Bearer
// header; the server only ever returns the logged-in user's own files.
// ---------------------------------------------------------------------------

function authHeaders(extra = {}) {
  const token = localStorage.getItem('drivefusion_token');
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
}

async function fileRequest(path, { method = 'GET', body, headers } = {}) {
  let response;
  try {
    response = await fetch(`${SERVER_URL}${path}`, {
      method,
      headers: authHeaders(headers),
      body,
    });
  } catch {
    throw new ApiError('Could not reach the server. Please check your connection.');
  }
  return response;
}

async function jsonRequest(path, options) {
  const response = await fileRequest(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.message || 'Request failed.', response.status);
  return data;
}

export const filesApi = {
  list({ q = '', sort = 'date', dir = 'desc', shared = false } = {}) {
    const params = new URLSearchParams({ sort, dir });
    if (q) params.set('q', q);
    if (shared) params.set('shared', '1');
    return jsonRequest(`/api/files?${params}`);
  },

  // Sends the raw file bytes; the name and type travel in the query string.
  upload(file) {
    const params = new URLSearchParams({ name: file.name, type: file.type || 'application/octet-stream' });
    return jsonRequest(`/api/files/upload?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
  },

  rename(id, name) {
    return jsonRequest(`/api/files/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },

  setShared(id, enabled) {
    return jsonRequest(`/api/files/${id}/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
  },

  remove(id) {
    return jsonRequest(`/api/files/${id}`, { method: 'DELETE' });
  },

  // Downloads through fetch so the Authorization header is sent, then saves the blob.
  async download(file) {
    const response = await fileRequest(`/api/files/${file.id}/download`);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data.message || 'Could not download the file.', response.status);
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  },

  shareUrl(token) {
    return `${SERVER_URL || window.location.origin}/api/share/${token}`;
  },
};

export const drivesApi = {
  list() {
    return jsonRequest('/api/drives');
  },

  // Asks the server for the provider's consent-screen address.
  connect(provider) {
    return jsonRequest(`/api/drives/${provider}/connect`, { method: 'POST' });
  },

  files(provider, q = '') {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    return jsonRequest(`/api/drives/${provider}/files?${params}`);
  },

  disconnect(provider) {
    return jsonRequest(`/api/drives/${provider}`, { method: 'DELETE' });
  },
};

export const poolApi = {
  summary(refresh = false) { return jsonRequest(`/api/pool/summary${refresh ? '?refresh=1' : ''}`); },
  connect() { return jsonRequest('/api/pool/accounts/connect', { method: 'POST' }); },
  removeAccount(id) { return jsonRequest(`/api/pool/accounts/${id}`, { method: 'DELETE' }); },
  items({ folder = null, q = '' } = {}) {
    const params = new URLSearchParams();
    if (folder) params.set('folder', folder);
    if (q) params.set('q', q);
    return jsonRequest(`/api/pool/items?${params}`);
  },
  createFolder(name, parent = null) {
    return jsonRequest('/api/pool/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent }) });
  },
  renameFolder(id, name) {
    return jsonRequest(`/api/pool/folders/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
  },
  removeFolder(id) { return jsonRequest(`/api/pool/folders/${id}`, { method: 'DELETE' }); },
  updateFile(id, patch) {
    return jsonRequest(`/api/pool/files/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  },
  removeFile(id) { return jsonRequest(`/api/pool/files/${id}`, { method: 'DELETE' }); },

  // XMLHttpRequest (not fetch) so the browser can report upload progress.
  upload(file, { folder = null, strategy = 'most-free', onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const params = new URLSearchParams({ name: file.name, type: file.type || 'application/octet-stream', strategy });
      if (folder) params.set('folder', folder);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${SERVER_URL}/api/pool/upload?${params}`);
      const token = localStorage.getItem('drivefusion_token');
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
      xhr.onerror = () => reject(new ApiError('Could not reach the server. Please check your connection.'));
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* not json */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(data.message || 'Upload failed.', xhr.status));
      };
      xhr.send(file);
    });
  },

  async download(file) {
    const response = await fileRequest(`/api/pool/files/${file.id}/download`);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data.message || 'Could not download the file.', response.status);
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url; link.download = file.name;
    document.body.appendChild(link); link.click(); link.remove();
    URL.revokeObjectURL(url);
  },
};
