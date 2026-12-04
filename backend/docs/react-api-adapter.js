/**
 * Drop-in API client for the OverThink React + Vite frontend (https://think-here.vercel.app)
 * Save inside your React project as: src/lib/api.js
 *
 * Environment configuration:
 * - Local development (.env.local):
 *     VITE_API_URL=http://localhost:5000/api
 * - Production (Vercel Project Settings -> Environment Variables, then Redeploy):
 *     VITE_API_URL=https://think-backend-2ren.onrender.com/api
 *
 * Note: Trailing slashes are trimmed automatically. Upload endpoints return paths
 * under `/uploads/<id>`; use `resolveAssetUrl(upload.url)` to prepend `API_BASE_URL`.
 */
const normalizeApiBaseUrl = (rawUrl) => {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
};

const PRODUCTION_API_URL = 'https://think-backend-2ren.onrender.com/api';
const REQUEST_TIMEOUT_MS = 45000;
const RETRYABLE_STATUS_CODES = new Set([502, 503, 504]);
const WAKE_RETRY_DELAY_MS = 6000;
const RECONNECT_RETRY_DELAY_MS = 2500;

let hasBackendResponded = false;
let hasAttemptedFirstRetry = false;

const isPrivateOrLocalHostname = (hostname = '') => {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
  );
};

const getDefaultApiBaseUrl = () => {
  if (typeof window !== 'undefined' && window.location) {
    const { protocol, hostname } = window.location;
    if (protocol === 'file:') return 'http://localhost:5000/api';
    if (isPrivateOrLocalHostname(hostname)) {
      return `${protocol}//${hostname}:5000/api`;
    }
  }
  return PRODUCTION_API_URL;
};

const API_BASE_URL =
  normalizeApiBaseUrl(import.meta.env?.VITE_API_URL) || getDefaultApiBaseUrl();
const API_ORIGIN = API_BASE_URL.replace(/\/api\/?$/, '');
const TOKEN_STORAGE_KEY = 'overthink_jwt_token';
const TAB_SECRET_KEY = 'overthink_tab_secret';
const TAB_SESSION_ID_KEY = 'overthink_session_id';

const generateRandomHex = (bytes = 24) => {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, '0');
};

export const getTabSecret = () => {
  try {
    let secret = sessionStorage.getItem(TAB_SECRET_KEY);
    if (!secret) {
      secret = generateRandomHex(24);
      sessionStorage.setItem(TAB_SECRET_KEY, secret);
    }
    return secret;
  } catch (_err) {
    return null;
  }
};

export const getSessionId = () => {
  try {
    return sessionStorage.getItem(TAB_SESSION_ID_KEY);
  } catch (_err) {
    return null;
  }
};

export const setSessionId = (sid) => {
  try {
    if (sid) sessionStorage.setItem(TAB_SESSION_ID_KEY, sid);
    else sessionStorage.removeItem(TAB_SESSION_ID_KEY);
  } catch (_err) {
    // Ignore storage errors in restricted WebViews
  }
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchWithTimeout = async (url, fetchOptions) => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    return await fetch(url, { ...fetchOptions, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
};

export const resolveAssetUrl = (pathOrUrl = '') => {
  const trimmed = String(pathOrUrl || '').trim();
  if (!trimmed) return '';
  if (/^(https?:\/\/|data:|blob:)/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('/api/uploads/') || trimmed.startsWith('/api/')) {
    return `${API_ORIGIN}${trimmed}`;
  }
  if (trimmed.startsWith('/uploads/')) {
    return `${API_BASE_URL}${trimmed}`;
  }
  return `${API_BASE_URL}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
};

export const getAuthToken = () => {
  try {
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch (_err) {
      // Ignore storage errors
    }
    return sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch (_err) {
    return null;
  }
};

export const setAuthToken = (token, sid = null) => {
  try {
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch (_err) {
      // Ignore storage errors
    }
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      if (sid) sessionStorage.setItem(TAB_SESSION_ID_KEY, sid);
    } else {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      sessionStorage.removeItem(TAB_SESSION_ID_KEY);
    }
  } catch (_err) {
    // Ignore storage errors in restricted WebViews
  }
};

export async function apiRequest(endpoint, options = {}) {
  const token = getAuthToken();
  const tabSecret = getTabSecret();
  const sid = getSessionId();
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };

  if (tabSecret && !headers['X-Tab-Secret']) {
    headers['X-Tab-Secret'] = tabSecret;
  }
  if (sid && !headers['X-Session-Id']) {
    headers['X-Session-Id'] = sid;
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const requestUrl = `${API_BASE_URL}${endpoint}`;
  const fetchOptions = { ...options, headers };

  let response;
  try {
    try {
      response = await fetchWithTimeout(requestUrl, fetchOptions);
      if (RETRYABLE_STATUS_CODES.has(response.status)) {
        if (!hasBackendResponded && !hasAttemptedFirstRetry) {
          throw Object.assign(new Error(`Server waking up (HTTP ${response.status})`), {
            isWakeRetryable: true,
          });
        }
        if (response.status === 503) {
          await wait(RECONNECT_RETRY_DELAY_MS);
          response = await fetchWithTimeout(requestUrl, fetchOptions);
        }
      }
    } catch (err) {
      const isNetworkOrTimeout =
        err?.isWakeRetryable || err?.name === 'AbortError' || err instanceof TypeError;

      if (!hasBackendResponded && !hasAttemptedFirstRetry && isNetworkOrTimeout) {
        hasAttemptedFirstRetry = true;
        await wait(WAKE_RETRY_DELAY_MS);
        response = await fetchWithTimeout(requestUrl, fetchOptions);
      } else {
        throw err;
      }
    }
  } catch (networkErr) {
    const friendlyMessage =
      networkErr?.name === 'AbortError'
        ? 'The server is taking too long to respond. Please try again shortly.'
        : 'Unable to reach the backend server right now. Please retry shortly.';
    const error = new Error(friendlyMessage);
    error.isNetworkError = true;
    throw error;
  }

  if (!RETRYABLE_STATUS_CODES.has(response.status)) {
    hasBackendResponded = true;
  }

  const payload = await response.json().catch(() => ({
    success: false,
    message: `Request failed with status ${response.status}`,
    data: null,
  }));

  if (!response.ok || payload.success === false) {
    const error = new Error(payload.message || 'API error');
    error.status = response.status;
    error.data = payload.data || null;
    throw error;
  }

  return payload;
}

export const overthinkApi = {
  health: () => apiRequest('/health'),
  register: async (body) => {
    const res = await apiRequest('/auth/register', { method: 'POST', body: JSON.stringify(body) });
    if (res.data?.token) setAuthToken(res.data.token, res.data?.session?.sid || null);
    return res;
  },
  login: async (body) => {
    const res = await apiRequest('/auth/login', { method: 'POST', body: JSON.stringify(body) });
    if (res.data?.token) setAuthToken(res.data.token, res.data?.session?.sid || null);
    return res;
  },
  verifySession: (sid) =>
    apiRequest(`/auth/session/verify${sid ? `?sid=${encodeURIComponent(sid)}` : ''}`, {
      method: 'POST',
      body: JSON.stringify({ sid: sid || getSessionId() }),
    }),
  resetPassword: (body) =>
    apiRequest('/auth/reset-password', { method: 'POST', body: JSON.stringify(body) }),
  logout: async (reason = 'manual_logout') => {
    const token = getAuthToken();
    const sid = getSessionId();
    const tabSecret = getTabSecret();
    setAuthToken(null);
    if (token || sid) {
      await apiRequest('/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ token, sid, tabSecret, reason }),
      }).catch(() => {});
    }
  },
  getMe: () => apiRequest('/auth/me'),
  updateMe: (body) => apiRequest('/auth/me', { method: 'PATCH', body: JSON.stringify(body) }),
  getConsultants: () => apiRequest('/auth/consultants'),
  submitThought: (body) => apiRequest('/thoughts', { method: 'POST', body: JSON.stringify(body) }),
  getMyThoughts: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiRequest(`/thoughts/my${q ? `?${q}` : ''}`);
  },
  getThoughtById: (id) => apiRequest(`/thoughts/${encodeURIComponent(id)}`),
  getThoughts: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiRequest(`/thoughts${q ? `?${q}` : ''}`);
  },
  acceptThought: (id) =>
    apiRequest(`/thoughts/${encodeURIComponent(id)}/accept`, { method: 'POST' }),
  updateThoughtStatus: (id, body) =>
    apiRequest(`/thoughts/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify(typeof body === 'string' ? { status: body } : body),
    }),
  toggleSaveThought: (id) =>
    apiRequest(`/thoughts/${encodeURIComponent(id)}/save`, { method: 'POST' }),
  toggleMuteThought: (id) =>
    apiRequest(`/thoughts/${encodeURIComponent(id)}/mute`, { method: 'PATCH' }),
  submitReply: (body) => apiRequest('/replies', { method: 'POST', body: JSON.stringify(body) }),
  getRepliesByThought: (thoughtId) => apiRequest(`/replies/${encodeURIComponent(thoughtId)}`),
  uploadFile: (body) => apiRequest('/uploads', { method: 'POST', body: JSON.stringify(body) }),
  getConversations: () => apiRequest('/conversations'),
  sendMessage: (convId, body) =>
    apiRequest(`/conversations/${encodeURIComponent(convId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  markConversationRead: (convId) =>
    apiRequest(`/conversations/${encodeURIComponent(convId)}/read`, { method: 'PATCH' }),
  deleteMessage: (convId, msgId) =>
    apiRequest(
      `/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`,
      { method: 'DELETE' }
    ),
  getNotifications: () => apiRequest('/notifications'),
  markNotificationRead: (id) =>
    apiRequest(`/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' }),
  markAllNotificationsRead: () => apiRequest('/notifications/read-all', { method: 'PATCH' }),
  getJobsState: () => apiRequest('/jobs/state'),
  toggleSaveJob: (jobId) =>
    apiRequest(`/jobs/${encodeURIComponent(jobId)}/save`, { method: 'POST' }),
  applyToJob: (jobId, body) =>
    apiRequest(`/jobs/${encodeURIComponent(jobId)}/apply`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getCalls: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiRequest(`/calls${q ? `?${q}` : ''}`);
  },
  getIceServers: () => apiRequest('/calls/ice-servers'),
  getActiveCall: () => apiRequest('/calls/active'),
  getCallPresence: (userId) => apiRequest(`/calls/presence/${encodeURIComponent(userId)}`),
  getCallById: (callId) => apiRequest(`/calls/${encodeURIComponent(callId)}`),
  initiateCall: (body) =>
    apiRequest('/calls/initiate', { method: 'POST', body: JSON.stringify(body) }),
  startCall: (body) => apiRequest('/calls', { method: 'POST', body: JSON.stringify(body) }),
  acceptCall: (callId) =>
    apiRequest(`/calls/${encodeURIComponent(callId)}/accept`, { method: 'PATCH' }),
  rejectCall: (callId, body = {}) =>
    apiRequest(`/calls/${encodeURIComponent(callId)}/reject`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  endCall: (callId, body = {}) =>
    apiRequest(`/calls/${encodeURIComponent(callId)}/end`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  getSocketConfig: () => ({
    url: API_ORIGIN,
    auth: {
      token: getAuthToken(),
      sid: getSessionId(),
      tabSecret: getTabSecret(),
    },
  }),
  subscribeNewsletter: (body) =>
    apiRequest('/newsletter', { method: 'POST', body: JSON.stringify(body) }),
};
