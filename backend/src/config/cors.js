const { AppError } = require('../middleware/errorHandler');

const VERCEL_PROJECT_ORIGIN_REGEX =
  /^https:\/\/(?:think(?:here)?|over-?think)(?:-[a-zA-Z0-9-]+)?\.vercel\.app$/i;
const LOCAL_OR_LAN_ORIGIN_REGEX =
  /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}|[a-zA-Z0-9-]+\.local)(?::\d+)?|(?:capacitor|ionic):\/\/localhost)$/i;

const DEFAULT_ALLOWED_ORIGINS = [
  'https://thinkhere.vercel.app',
  'https://think-here.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
];

let cachedEnvKey = null;
let cachedAllowedOrigins = null;

/**
 * Normalizes a configured CORS origin string to its canonical scheme + host + port.
 */
const normalizeOriginEntry = (rawOrigin) => {
  const cleaned = String(rawOrigin || '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();

  if (!cleaned) return '';
  if (cleaned === '*') return '*';

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Keep custom schemes (e.g. capacitor://localhost) intact
  }

  return cleaned.replace(/\/+$/, '');
};

/**
 * Parses allowed origins from defaults and environment variables, cached per env signature.
 */
const parseAllowedOrigins = () => {
  const envKey = `${process.env.CLIENT_URL || ''}|${process.env.CLIENT_ORIGINS || ''}|${process.env.RENDER_EXTERNAL_URL || ''}`;
  if (cachedAllowedOrigins && cachedEnvKey === envKey) {
    return cachedAllowedOrigins;
  }

  const configured = String(`${process.env.CLIENT_URL || ''},${process.env.CLIENT_ORIGINS || ''}`)
    .split(',')
    .map(normalizeOriginEntry)
    .filter((entry) => entry && entry !== '*');

  const renderExternalUrl = normalizeOriginEntry(process.env.RENDER_EXTERNAL_URL || '');

  cachedAllowedOrigins = [
    ...new Set([
      ...DEFAULT_ALLOWED_ORIGINS,
      ...configured,
      ...(renderExternalUrl ? [renderExternalUrl] : []),
    ]),
  ];
  cachedEnvKey = envKey;
  return cachedAllowedOrigins;
};

/**
 * Determines whether a given request Origin header is permitted by CORS policy.
 */
const isOriginAllowed = (origin) => {
  if (origin === 'null' && process.env.NODE_ENV !== 'production') {
    return true;
  }

  const normalizedOrigin = normalizeOriginEntry(origin);
  const allowedOrigins = parseAllowedOrigins();

  if (allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  if (VERCEL_PROJECT_ORIGIN_REGEX.test(normalizedOrigin)) {
    return true;
  }

  if (
    process.env.ALLOW_LAN_ORIGINS !== 'false' &&
    LOCAL_OR_LAN_ORIGIN_REGEX.test(normalizedOrigin)
  ) {
    return true;
  }

  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || isOriginAllowed(origin)) {
      return callback(null, true);
    }
    return callback(new AppError(`CORS policy: Origin '${origin}' is not allowed.`, 403));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Accept',
    'Range',
    'If-Range',
    'X-Requested-With',
    'X-Tab-Secret',
    'X-Session-Id',
  ],
  exposedHeaders: [
    'Accept-Ranges',
    'Content-Range',
    'Content-Length',
    'Content-Disposition',
  ],
  maxAge: 86400,
  optionsSuccessStatus: 204,
};

module.exports = {
  normalizeOriginEntry,
  parseAllowedOrigins,
  isOriginAllowed,
  corsOptions,
};
