/**
 * WebRTC STUN/TURN ICE configuration and call timing defaults.
 * Supports static TURN credentials, Coturn HMAC-SHA1 time-limited credentials,
 * Metered.ca TURN API, Twilio NTS, and custom ICE_SERVERS_JSON, falling back
 * gracefully to public STUN servers when no TURN variables are configured.
 */
const crypto = require('crypto');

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
const DEFAULT_TURN_TTL_SECONDS = 12 * 60 * 60;
const DYNAMIC_ICE_CACHE_TTL_MS = 10 * 60 * 1000;

let meteredCache = {
  key: '',
  expiresAt: 0,
  servers: null,
};

let twilioCache = {
  key: '',
  expiresAt: 0,
  servers: null,
};

let cloudflareCache = {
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

const isTurnsUrl = (url) => /^turns:/i.test(String(url || '').trim());

const isTurnServerEntry = (entry) => {
  if (!entry || !entry.urls) return false;
  const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  return urls.some((u) => /^turns?:/i.test(String(u || '').trim()));
};

const hasValidTurnCredentials = (entry) =>
  isTurnServerEntry(entry) &&
  typeof entry?.username === 'string' &&
  entry.username.trim().length > 0 &&
  typeof entry?.credential === 'string' &&
  entry.credential.trim().length > 0;

const hasTlsTurnEntry = (entry) => {
  if (!entry || !entry.urls) return false;
  const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  return urls.some(isTurnsUrl);
};

const sortTurnUrlsTlsFirst = (urls = []) =>
  [...new Set(urls.map((u) => String(u || '').trim()).filter(Boolean))].sort((a, b) => {
    const aTls = isTurnsUrl(a) ? 0 : 1;
    const bTls = isTurnsUrl(b) ? 0 : 1;
    if (aTls !== bTls) return aTls - bTls;
    const a443 = /:443(?:[?]|$)/.test(a) ? 0 : 1;
    const b443 = /:443(?:[?]|$)/.test(b) ? 0 : 1;
    return a443 - b443;
  });

const prioritizeIceServers = (servers = []) => {
  const tlsTurn = [];
  const plainTurn = [];
  const stunOnly = [];

  servers.forEach((entry) => {
    if (hasTlsTurnEntry(entry)) {
      tlsTurn.push(entry);
    } else if (isTurnServerEntry(entry)) {
      plainTurn.push(entry);
    } else {
      stunOnly.push(entry);
    }
  });

  return [...stunOnly, ...tlsTurn, ...plainTurn];
};

const sanitizeIceServerEntry = (entry) => {
  if (!entry || typeof entry !== 'object') return null;

  const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  const urls = sortTurnUrlsTlsFirst(rawUrls);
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

const generateCoturnHmacCredentials = (secret, userId = 'overthink') => {
  const ttlSeconds = clampNumber(
    process.env.TURN_CREDENTIAL_TTL_SECONDS,
    DEFAULT_TURN_TTL_SECONDS,
    60,
    7 * 24 * 60 * 60
  );
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const safeIdentity = String(userId || 'overthink')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 48) || 'overthink';
  const username = `${expiry}:${safeIdentity}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
};

const buildStaticTurnServers = ({ userId = null } = {}) => {
  const splitList = (raw) =>
    String(raw || '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

  const turnsUrls = splitList(process.env.TURNS_URL);
  const turnUrls = splitList(process.env.TURN_URL);
  const combinedUrls = splitList(process.env.TURN_URLS);

  if (turnsUrls.length === 0 && turnUrls.length === 0 && combinedUrls.length === 0) {
    return [];
  }

  const turnSecret = String(process.env.TURN_SECRET || process.env.COTURN_SECRET || '').trim();
  let username = String(process.env.TURN_USERNAME || '').trim();
  let credential = String(process.env.TURN_CREDENTIAL || '').trim();

  if (turnSecret && (!username || !credential)) {
    const generated = generateCoturnHmacCredentials(turnSecret, userId);
    username = generated.username;
    credential = generated.credential;
  }

  const makeEntry = (urls) => {
    const entry = { urls: urls.length === 1 ? urls[0] : urls };
    if (username) entry.username = username;
    if (credential) entry.credential = credential;
    return entry;
  };

  const entries = [];
  if (turnsUrls.length > 0) entries.push(makeEntry(turnsUrls));
  if (turnUrls.length > 0) entries.push(makeEntry(turnUrls));
  if (combinedUrls.length > 0) entries.push(makeEntry(combinedUrls));
  return entries;
};

const buildConfiguredStunServers = () => {
  const urls = String(process.env.STUN_URLS || '')
    .split(',').map((url) => url.trim()).filter((url) => /^stun:/i.test(url));
  return urls.length ? [{ urls: urls.length === 1 ? urls[0] : urls }] : [];
};

const resolveMeteredEndpoint = () => {
  const apiKey = String(
    process.env.METERED_API_KEY || process.env.METERED_TURN_API_KEY || ''
  ).trim();
  if (!apiKey) return null;

  const explicitUrl = String(process.env.METERED_TURN_URL || '').trim();
  if (explicitUrl) {
    const separator = explicitUrl.includes('?') ? '&' : '?';
    return explicitUrl.includes('apiKey=')
      ? explicitUrl
      : `${explicitUrl}${separator}apiKey=${encodeURIComponent(apiKey)}`;
  }

  const rawDomain = String(
    process.env.METERED_DOMAIN || process.env.METERED_TURN_DOMAIN || ''
  ).trim();
  const appName = String(process.env.METERED_APP_NAME || '').trim();
  const normalizedRawDomain = rawDomain
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const domain = normalizedRawDomain
    ? normalizedRawDomain.includes('.')
      ? normalizedRawDomain
      : `${normalizedRawDomain}.metered.live`
    : appName
      ? `${appName.replace(/\.metered\.live$/i, '')}.metered.live`
      : '';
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
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.iceServers)
        ? payload.iceServers
        : [];
    const cleaned = list.map(sanitizeIceServerEntry).filter(Boolean);

    if (cleaned.length > 0) {
      meteredCache = {
        key: endpoint,
        expiresAt: Date.now() + DYNAMIC_ICE_CACHE_TTL_MS,
        servers: cleaned,
      };
    }
    return cleaned;
  } catch (err) {
    console.warn('[WebRTC] Metered TURN lookup failed, falling back to STUN/static ICE:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
};

const fetchTwilioNtsServers = async () => {
  const accountSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
  const authToken = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
  if (!accountSid || !authToken) return [];

  const cacheKey = accountSid;
  if (
    twilioCache.servers &&
    twilioCache.key === cacheKey &&
    Date.now() < twilioCache.expiresAt
  ) {
    return twilioCache.servers;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const basicAuth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Tokens.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json();
    const rawList = Array.isArray(payload?.ice_servers) ? payload.ice_servers : [];
    const cleaned = rawList
      .map((item) =>
        sanitizeIceServerEntry({
          urls: item.urls || item.url,
          username: item.username,
          credential: item.credential,
        })
      )
      .filter(Boolean);

    const ttlSeconds = Number(payload?.ttl) || 600;
    const cacheMs = Math.min(DYNAMIC_ICE_CACHE_TTL_MS, Math.max(30_000, (ttlSeconds - 60) * 1000));
    twilioCache = {
      key: cacheKey,
      expiresAt: Date.now() + cacheMs,
      servers: cleaned,
    };
    return cleaned;
  } catch (err) {
    console.warn('[WebRTC] Twilio NTS lookup failed, falling back to STUN/static ICE:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
};

const fetchCloudflareTurnServers = async () => {
  const tokenId = String(process.env.CLOUDFLARE_TURN_TOKEN_ID || '').trim();
  const apiToken = String(process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  if (!tokenId || !apiToken) return [];

  if (
    cloudflareCache.servers &&
    cloudflareCache.key === tokenId &&
    Date.now() < cloudflareCache.expiresAt
  ) {
    return cloudflareCache.servers;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: DEFAULT_TURN_TTL_SECONDS }),
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json();
    const rawList = Array.isArray(payload?.iceServers)
      ? payload.iceServers
      : payload?.iceServers
        ? [payload.iceServers]
        : [];
    const cleaned = rawList.map(sanitizeIceServerEntry).filter(Boolean);

    if (cleaned.length > 0) {
      cloudflareCache = {
        key: tokenId,
        expiresAt: Date.now() + DYNAMIC_ICE_CACHE_TTL_MS,
        servers: cleaned,
      };
    }
    return cleaned;
  } catch (err) {
    console.warn('[WebRTC] Cloudflare TURN lookup failed, falling back to STUN/static ICE:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * Returns WebRTC RTCIceServer configuration and call timing settings.
 */
const getWebRTCConfig = async ({ userId = null } = {}) => {
  const baseStun =
    process.env.WEBRTC_DISABLE_DEFAULT_STUN === 'true' ? [] : [...DEFAULT_STUN_SERVERS];
  const customJsonServers = parseCustomIceServersJson();
  const staticTurnServers = buildStaticTurnServers({ userId });
  const [meteredServers, twilioServers, cloudflareServers] = await Promise.all([
    fetchMeteredTurnServers(),
    fetchTwilioNtsServers(),
    fetchCloudflareTurnServers(),
  ]);

  const iceServers = prioritizeIceServers([
    ...baseStun,
    ...buildConfiguredStunServers(),
    ...customJsonServers,
    ...staticTurnServers,
    ...meteredServers,
    ...twilioServers,
    ...cloudflareServers,
  ]);

  const { ringTimeoutMs, disconnectGraceMs } = getCallTimingConfig();
  return {
    iceServers,
    hasTurn: iceServers.some(hasValidTurnCredentials),
    ringTimeoutMs,
    disconnectGraceMs,
  };
};

const clearIceServerCache = () => {
  meteredCache = { key: '', expiresAt: 0, servers: null };
  twilioCache = { key: '', expiresAt: 0, servers: null };
  cloudflareCache = { key: '', expiresAt: 0, servers: null };
};

module.exports = {
  DEFAULT_STUN_SERVERS,
  DEFAULT_RING_TIMEOUT_MS,
  DEFAULT_DISCONNECT_GRACE_MS,
  getCallTimingConfig,
  getWebRTCConfig,
  clearIceServerCache,
};
