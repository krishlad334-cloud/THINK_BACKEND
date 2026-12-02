/**
 * OverThink Frontend API Client
 * Single source of truth for API_BASE_URL, JWT storage, Render wake-up handling, and fetch helpers.
 */
(function (global) {
  // ============================================================================
  // PRODUCTION BACKEND URL — live Render Web Service URL
  // ============================================================================
  const PRODUCTION_API_URL = 'https://overthink-backend.onrender.com/api';
  const FRONTEND_DEV_PORTS = new Set(['3000', '4173', '5173', '5174', '5500', '5501', '8000', '8080', '8888']);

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

  const resolveApiBaseUrl = () => {
    const { protocol, hostname, port, origin } = window.location;
    if (protocol === 'file:') {
      return 'http://localhost:5000/api';
    }
    if (isPrivateOrLocalHostname(hostname)) {
      if (FRONTEND_DEV_PORTS.has(port)) {
        return `${protocol}//${hostname}:5000/api`;
      }
      return `${origin}/api`;
    }
    return PRODUCTION_API_URL;
  };

  const API_BASE_URL = resolveApiBaseUrl();

  const API_ORIGIN = API_BASE_URL.replace(/\/api\/?$/, '');
  const TOKEN_KEY = 'overthink_jwt_token';
  const USER_KEY = 'overthink_auth_user';

  const WAKEUP_NOTICE_DELAY_MS = 3500;
  const WAKEUP_RETRY_DELAY_MS = 7000;
  const RECONNECT_RETRY_DELAY_MS = 2500;
  const REQUEST_TIMEOUT_MS = 45000;
  const WAKEUP_STATUS_CODES = new Set([502, 503, 504]);

  let hasBackendResponded = false;
  let hasAttemptedFirstRetry = false;

  const safeStorageGet = (key) => {
    try {
      return localStorage.getItem(key);
    } catch (_err) {
      return null;
    }
  };

  const safeStorageSet = (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch (_err) {
      // Ignore storage failures in restricted mobile/private WebViews
    }
  };

  const safeStorageRemove = (key) => {
    try {
      localStorage.removeItem(key);
    } catch (_err) {
      // Ignore storage failures in restricted mobile/private WebViews
    }
  };

  const getToken = () => safeStorageGet(TOKEN_KEY);

  const getStoredUser = () => {
    try {
      const raw = safeStorageGet(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_err) {
      return null;
    }
  };

  const setSession = (token, user) => {
    if (token) safeStorageSet(TOKEN_KEY, token);
    if (user) safeStorageSet(USER_KEY, JSON.stringify(user));
  };

  const clearSession = () => {
    safeStorageRemove(TOKEN_KEY);
    safeStorageRemove(USER_KEY);
  };

  const resolveAssetUrl = (pathOrUrl = '') => {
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

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const getOrCreateWakeBanner = () => {
    let banner = document.getElementById('overthinkWakeBanner');
    if (banner) return banner;

    banner = document.createElement('div');
    banner.id = 'overthinkWakeBanner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    banner.style.cssText = [
      'display: none',
      'background: rgba(251, 191, 36, 0.14)',
      'border-bottom: 1px solid rgba(251, 191, 36, 0.35)',
      'color: #fde68a',
      'padding: 10px 20px',
      'font-size: 0.9rem',
      'text-align: center',
    ].join('; ');

    const navbar = document.querySelector('.navbar');
    if (navbar && navbar.parentNode) {
      navbar.parentNode.insertBefore(banner, navbar.nextSibling);
    } else if (document.body) {
      document.body.prepend(banner);
    }
    return banner;
  };

  const showWakeBanner = (message) => {
    const banner = getOrCreateWakeBanner();
    banner.textContent = message;
    banner.style.display = 'block';
    window.dispatchEvent(new CustomEvent('overthink:wakeup', { detail: { waking: true, message } }));
  };

  const hideWakeBanner = () => {
    const banner = document.getElementById('overthinkWakeBanner');
    if (banner) {
      banner.style.display = 'none';
      banner.textContent = '';
    }
    window.dispatchEvent(new CustomEvent('overthink:wakeup', { detail: { waking: false, message: '' } }));
  };

  const fetchWithTimeout = async (url, fetchOptions) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      return await fetch(url, {
        ...fetchOptions,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  };

  /**
   * Perform a JSON fetch request with optional JWT Authorization header.
   * Automatically shows a wake-up notice and retries the first cold-start failure once after 7s.
   */
  const apiRequest = async (endpoint, options = {}) => {
    const token = getToken();
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };

    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const requestUrl = `${API_BASE_URL}${endpoint}`;
    const fetchOptions = { ...options, headers };

    let slowNoticeTimer = null;
    if (!hasBackendResponded) {
      slowNoticeTimer = setTimeout(() => {
        showWakeBanner(
          'Backend server is waking up (free hosting spins down after inactivity). Please wait a moment...'
        );
      }, WAKEUP_NOTICE_DELAY_MS);
    }

    let response;
    try {
      try {
        response = await fetchWithTimeout(requestUrl, fetchOptions);
        if (WAKEUP_STATUS_CODES.has(response.status)) {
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
          showWakeBanner(
            `Backend server is waking up (Render free plan sleeps when idle) — retrying automatically in ${
              WAKEUP_RETRY_DELAY_MS / 1000
            } seconds...`
          );
          await wait(WAKEUP_RETRY_DELAY_MS);
          response = await fetchWithTimeout(requestUrl, fetchOptions);
        } else {
          throw err;
        }
      }
    } catch (networkErr) {
      if (slowNoticeTimer) clearTimeout(slowNoticeTimer);
      hideWakeBanner();
      const friendlyMessage =
        networkErr?.name === 'AbortError'
          ? 'The server is still starting up. Please try again in a few seconds.'
          : 'Unable to reach the backend server right now. If this is the first visit, it may still be waking up — please retry shortly.';
      throw new Error(friendlyMessage);
    }

    if (slowNoticeTimer) clearTimeout(slowNoticeTimer);

    if (!WAKEUP_STATUS_CODES.has(response.status)) {
      hasBackendResponded = true;
      hideWakeBanner();
    }

    const payload = await response.json().catch(() => ({
      success: false,
      message: `Server returned status ${response.status}`,
      data: null,
    }));

    if (!response.ok || payload.success === false) {
      const error = new Error(payload.message || 'Request failed');
      error.status = response.status;
      error.data = payload.data || null;
      throw error;
    }

    return payload;
  };

  const OverThinkAPI = {
    API_BASE_URL,
    API_ORIGIN,
    resolveAssetUrl,
    getToken,
    getStoredUser,
    setSession,
    clearSession,

    healthCheck: () => apiRequest('/health'),

    register: async (body) => {
      const res = await apiRequest('/auth/register', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (res.data?.token) {
        setSession(res.data.token, res.data.user);
      }
      return res;
    },

    login: async (body) => {
      const res = await apiRequest('/auth/login', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (res.data?.token) {
        setSession(res.data.token, res.data.user);
      }
      return res;
    },

    getMe: () => apiRequest('/auth/me'),

    updateMe: (body) =>
      apiRequest('/auth/me', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    resetPassword: (body) =>
      apiRequest('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getConsultants: () => apiRequest('/auth/consultants'),

    logout: () => {
      clearSession();
    },

    submitThought: (body) =>
      apiRequest('/thoughts', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getMyThoughts: (params = {}) => {
      const query = new URLSearchParams(params).toString();
      return apiRequest(`/thoughts/my${query ? `?${query}` : ''}`);
    },

    getThoughtById: (id) => apiRequest(`/thoughts/${encodeURIComponent(id)}`),

    getThoughts: (params = {}) => {
      const cleanParams = Object.fromEntries(
        Object.entries(params).filter(([, value]) => value !== undefined && value !== '')
      );
      const query = new URLSearchParams(cleanParams).toString();
      return apiRequest(`/thoughts${query ? `?${query}` : ''}`);
    },

    acceptThought: (id) =>
      apiRequest(`/thoughts/${encodeURIComponent(id)}/accept`, {
        method: 'POST',
      }),

    updateThoughtStatus: (id, status) =>
      apiRequest(`/thoughts/${encodeURIComponent(id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify(typeof status === 'string' ? { status } : status),
      }),

    toggleSaveThought: (id) =>
      apiRequest(`/thoughts/${encodeURIComponent(id)}/save`, {
        method: 'POST',
      }),

    toggleMuteThought: (id) =>
      apiRequest(`/thoughts/${encodeURIComponent(id)}/mute`, {
        method: 'PATCH',
      }),

    submitReply: (body) =>
      apiRequest('/replies', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getRepliesByThought: (thoughtId) => apiRequest(`/replies/${encodeURIComponent(thoughtId)}`),

    uploadFile: (body) =>
      apiRequest('/uploads', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getConversations: () => apiRequest('/conversations'),

    sendMessage: (convId, body) =>
      apiRequest(`/conversations/${encodeURIComponent(convId)}/messages`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    markConversationRead: (convId) =>
      apiRequest(`/conversations/${encodeURIComponent(convId)}/read`, {
        method: 'PATCH',
      }),

    deleteMessage: (convId, msgId) =>
      apiRequest(`/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`, {
        method: 'DELETE',
      }),

    getNotifications: () => apiRequest('/notifications'),

    markNotificationRead: (id) =>
      apiRequest(`/notifications/${encodeURIComponent(id)}/read`, {
        method: 'PATCH',
      }),

    markAllNotificationsRead: () =>
      apiRequest('/notifications/read-all', {
        method: 'PATCH',
      }),

    getJobsState: () => apiRequest('/jobs/state'),

    toggleSaveJob: (jobId) =>
      apiRequest(`/jobs/${encodeURIComponent(jobId)}/save`, {
        method: 'POST',
      }),

    applyToJob: (jobId, body) =>
      apiRequest(`/jobs/${encodeURIComponent(jobId)}/apply`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getCalls: () => apiRequest('/calls'),

    startCall: (body) =>
      apiRequest('/calls', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    endCall: (callId, body = {}) =>
      apiRequest(`/calls/${encodeURIComponent(callId)}/end`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    subscribeNewsletter: (body) =>
      apiRequest('/newsletter', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
  };

  global.OverThinkAPI = OverThinkAPI;
})(window);
