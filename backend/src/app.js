const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const mongoose = require('mongoose');

const authRoutes = require('./routes/authRoutes');
const thoughtRoutes = require('./routes/thoughtRoutes');
const replyRoutes = require('./routes/replyRoutes');
const newsletterRoutes = require('./routes/newsletterRoutes');
const conversationRoutes = require('./routes/conversationRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const jobRoutes = require('./routes/jobRoutes');
const callRoutes = require('./routes/callRoutes');
const { getUploadById } = require('./controllers/uploadController');
const { apiLimiter } = require('./middleware/rateLimiters');
const { idParamRule } = require('./middleware/validate');
const { AppError, notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { sendResponse } = require('./utils/response');

const app = express();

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
    // Fall back to trimmed string for custom schemes or non-URL values
  }

  return cleaned.replace(/\/+$/, '');
};

const parseAllowedOrigins = () => {
  const configured = String(process.env.CLIENT_URL || '')
    .split(',')
    .map(normalizeOriginEntry)
    .filter(Boolean);

  const renderExternalUrl = normalizeOriginEntry(process.env.RENDER_EXTERNAL_URL || '');

  return [...new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured, ...(renderExternalUrl ? [renderExternalUrl] : [])])];
};

const isOriginAllowed = (origin) => {
  if (origin === 'null' && process.env.NODE_ENV !== 'production') {
    return true;
  }

  const normalizedOrigin = normalizeOriginEntry(origin);
  const allowedOrigins = parseAllowedOrigins();

  if (allowedOrigins.includes('*') || allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  if (VERCEL_PROJECT_ORIGIN_REGEX.test(normalizedOrigin)) {
    return true;
  }

  if (process.env.ALLOW_LAN_ORIGINS !== 'false' && LOCAL_OR_LAN_ORIGIN_REGEX.test(normalizedOrigin)) {
    return true;
  }

  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }

    if (isOriginAllowed(origin)) {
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
    'X-Requested-With',
    'X-Tab-Secret',
    'X-Session-Id',
  ],
  optionsSuccessStatus: 204,
};

const lightweightHealthHandler = (_req, res) => {
  return sendResponse(res, 200, 'OverThink server is healthy.', {
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
};

const apiHealthHandler = (_req, res) => {
  const dbReadyState = mongoose.connection.readyState;
  const dbStatusMap = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };

  return sendResponse(res, 200, 'OverThink API is running.', {
    status: 'ok',
    database: dbStatusMap[dbReadyState] || 'unknown',
    dbReady: dbReadyState === 1,
    dbName: dbReadyState === 1 ? mongoose.connection.name : null,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
};

const DB_READY_WAIT_MS = Number(process.env.DB_READY_WAIT_MS) || 12000;
let pendingDbReadyPromise = null;

const waitForDatabaseReady = () => {
  if (mongoose.connection.readyState === 1) return Promise.resolve(true);
  if (mongoose.connection.readyState !== 2) return Promise.resolve(false);

  if (!pendingDbReadyPromise) {
    pendingDbReadyPromise = new Promise((resolve) => {
      let settled = false;

      const finish = (ready) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        mongoose.connection.off('connected', onConnected);
        mongoose.connection.off('error', onFailed);
        mongoose.connection.off('disconnected', onFailed);
        pendingDbReadyPromise = null;
        resolve(ready);
      };

      const onConnected = () => finish(true);
      const onFailed = () => finish(mongoose.connection.readyState === 1);
      const timer = setTimeout(
        () => finish(mongoose.connection.readyState === 1),
        DB_READY_WAIT_MS
      );
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      mongoose.connection.once('connected', onConnected);
      mongoose.connection.once('error', onFailed);
      mongoose.connection.once('disconnected', onFailed);

      // Re-check after registering listeners in case connection completed concurrently
      if (mongoose.connection.readyState === 1) {
        finish(true);
      } else if (mongoose.connection.readyState !== 2) {
        finish(false);
      }
    });
  }

  return pendingDbReadyPromise;
};

const requireDatabaseReady = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState === 1) {
      return next();
    }

    const ready = await waitForDatabaseReady();
    if (res.writableEnded || req.aborted) {
      return undefined;
    }

    if (ready || mongoose.connection.readyState === 1) {
      return next();
    }

    return next(
      new AppError(
        'Database is connecting or unavailable. Please try again in a few seconds.',
        503
      )
    );
  } catch (err) {
    return next(err);
  }
};

app.set('trust proxy', 1);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false,
  })
);
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.text({ type: 'text/plain', limit: '32kb' }));

app.get('/health', lightweightHealthHandler);
app.get('/api/health', apiHealthHandler);

app.use('/api', apiLimiter);
app.use('/api', requireDatabaseReady);

app.use('/api/auth', authRoutes);
app.use('/api/thoughts', thoughtRoutes);
app.use('/api/replies', replyRoutes);
app.use('/api/newsletter', newsletterRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/calls', callRoutes);
app.use('/api', notFoundHandler);

// Allow direct asset URLs like /uploads/<id> in addition to /api/uploads/<id>
app.get('/uploads/:id', apiLimiter, requireDatabaseReady, idParamRule('id'), getUploadById);

app.get('/', (_req, res) => {
  return sendResponse(res, 200, 'OverThink API is running.', {
    status: 'ok',
    health: '/health',
    apiHealth: '/api/health',
  });
});

app.get('/favicon.ico', (_req, res) => res.status(204).end());

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
