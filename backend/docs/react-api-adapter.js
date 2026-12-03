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
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch (_err) {
    return null;
  }
};

export const setAuthToken = (token) => {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch (_err) {
    // Ignore storage errors in restricted WebViews
  }
};

export async function apiRequest(endpoint, options = {}) {
  const token = getAuthToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };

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
    if (res.data?.token) setAuthToken(res.data.token);
    return res;
  },
  login: async (body) => {
    const res = await apiRequest('/auth/login', { method: 'POST', body: JSON.stringify(body) });
    if (res.data?.token) setAuthToken(res.data.token);
    return res;
  },
  resetPassword: (body) =>
    apiRequest('/auth/reset-password', { method: 'POST', body: JSON.stringify(body) }),
  logout: () => setAuthToken(null),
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
  getCalls: () => apiRequest('/calls'),
  startCall: (body) => apiRequest('/calls', { method: 'POST', body: JSON.stringify(body) }),
  endCall: (callId, body = {}) =>
    apiRequest(`/calls/${encodeURIComponent(callId)}/end`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  subscribeNewsletter: (body) =>
    apiRequest('/newsletter', { method: 'POST', body: JSON.stringify(body) }),
};
