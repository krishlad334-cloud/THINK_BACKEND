/**
 * WebRTC STUN/TURN ICE configuration and call timing defaults.
 * Works out-of-the-box with free STUN servers and supports optional TURN
 * credentials via environment variables for strict NAT/firewall networks.
 */

const DEFAULT_STUN_SERVERS = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun3.l.google.com:19302',
    ],
  },
];

const DEFAULT_RING_TIMEOUT_MS = 45000;
const DEFAULT_DISCONNECT_GRACE_MS = 15000;
const METERED_CACHE_TTL_MS = 10 * 60 * 1000;

let meteredCache = {
  key: '',
  expiresAt: 0,
  servers: null,
};

const clampNumber = (rawValue, fallback, min, max) => {
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
};

const getCallTimingConfig = () => ({
  ringTimeoutMs: clampNumber(
    process.env.CALL_RING_TIMEOUT_MS,
    DEFAULT_RING_TIMEOUT_MS,
    15000,
    120000
  ),
  disconnectGraceMs: clampNumber(
    process.env.CALL_DISCONNECT_GRACE_MS,
    DEFAULT_DISCONNECT_GRACE_MS,
    3000,
    60000
  ),
});

const isTurnServerEntry = (entry) => {
  if (!entry || !entry.urls) return false;
  const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  return urls.some((u) => /^turns?:/i.test(String(u || '').trim()));
};

const sanitizeIceServerEntry = (entry) => {
  if (!entry || typeof entry !== 'object') return null;

  const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  const urls = rawUrls.map((u) => String(u || '').trim()).filter(Boolean);
  if (urls.length === 0) return null;

  const cleaned = { urls: urls.length === 1 ? urls[0] : urls };
  if (typeof entry.username === 'string' && entry.username.trim()) {
    cleaned.username = entry.username.trim();
  }
  if (typeof entry.credential === 'string' && entry.credential.trim()) {
    cleaned.credential = entry.credential.trim();
  }
  return cleaned;
};

const parseCustomIceServersJson = () => {
  const rawJson = String(process.env.ICE_SERVERS_JSON || '').trim();
  if (!rawJson) return [];

  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(sanitizeIceServerEntry).filter(Boolean);
  } catch (err) {
    console.warn('[WebRTC] Invalid ICE_SERVERS_JSON ignored:', err.message);
    return [];
  }
};

const buildStaticTurnServers = () => {
  const rawUrls = String(process.env.TURN_URLS || '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  if (rawUrls.length === 0) return [];

  const server = {
    urls: rawUrls.length === 1 ? rawUrls[0] : rawUrls,
  };

  const username = String(process.env.TURN_USERNAME || '').trim();
  const credential = String(process.env.TURN_CREDENTIAL || '').trim();
  if (username) server.username = username;
  if (credential) server.credential = credential;

  return [server];
};

const resolveMeteredEndpoint = () => {
  const apiKey = String(process.env.METERED_TURN_API_KEY || '').trim();
  if (!apiKey) return null;

  const explicitUrl = String(process.env.METERED_TURN_URL || '').trim();
  if (explicitUrl) {
    const separator = explicitUrl.includes('?') ? '&' : '?';
    return explicitUrl.includes('apiKey=')
      ? explicitUrl
      : `${explicitUrl}${separator}apiKey=${encodeURIComponent(apiKey)}`;
  }

  const domain = String(process.env.METERED_TURN_DOMAIN || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!domain) return null;

  return `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`;
};

const fetchMeteredTurnServers = async () => {
  const endpoint = resolveMeteredEndpoint();
  if (!endpoint) return [];

  if (
    meteredCache.servers &&
    meteredCache.key === endpoint &&
    Date.now() < meteredCache.expiresAt
  ) {
    return meteredCache.servers;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const response = await fetch(endpoint, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json();
    const list = Array.isArray(payload) ? payload : [];
    const cleaned = list.map(sanitizeIceServerEntry).filter(Boolean);

    meteredCache = {
      key: endpoint,
      expiresAt: Date.now() + METERED_CACHE_TTL_MS,
      servers: cleaned,
    };
    return cleaned;
  } catch (err) {
    console.warn('[WebRTC] Metered TURN lookup failed, falling back to STUN/static ICE:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * Returns WebRTC RTCIceServer configuration and call timing settings.
 */
const getWebRTCConfig = async () => {
  const baseStun =
    process.env.WEBRTC_DISABLE_DEFAULT_STUN === 'true' ? [] : [...DEFAULT_STUN_SERVERS];
  const customJsonServers = parseCustomIceServersJson();
  const staticTurnServers = buildStaticTurnServers();
  const meteredServers = await fetchMeteredTurnServers();

  const iceServers = [
    ...baseStun,
    ...customJsonServers,
    ...staticTurnServers,
    ...meteredServers,
  ];

  const { ringTimeoutMs, disconnectGraceMs } = getCallTimingConfig();
  return {
    iceServers,
    hasTurn: iceServers.some(isTurnServerEntry),
    ringTimeoutMs,
    disconnectGraceMs,
  };
};

module.exports = {
  DEFAULT_STUN_SERVERS,
  DEFAULT_RING_TIMEOUT_MS,
  DEFAULT_DISCONNECT_GRACE_MS,
  getCallTimingConfig,
  getWebRTCConfig,
};
