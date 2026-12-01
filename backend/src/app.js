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
const { apiLimiter } = require('./middleware/rateLimiters');
const { AppError, notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { sendResponse } = require('./utils/response');

const app = express();

const VERCEL_PREVIEW_ORIGIN_REGEX = /^https:\/\/thinkhere-[a-zA-Z0-9-]+\.vercel\.app$/;

const parseAllowedOrigins = () => {
  const raw = process.env.CLIENT_URL || '';
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
};

const isOriginAllowed = (origin) => {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const allowedOrigins = parseAllowedOrigins();

  if (allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  return VERCEL_PREVIEW_ORIGIN_REGEX.test(normalizedOrigin);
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
  allowedHeaders: ['Content-Type', 'Authorization'],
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
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
};

app.set('trust proxy', 1);

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Lightweight health check (no DB touch) + detailed API health check (before rate limiter)
app.get('/health', lightweightHealthHandler);
app.get('/api/health', apiHealthHandler);

app.use('/api', apiLimiter);

// Fail fast with 503 if MongoDB is not connected instead of waiting 10s on Mongoose query buffering
app.use('/api', (req, _res, next) => {
  if (mongoose.connection.readyState !== 1) {
    return next(
      new AppError(
        'Database is connecting or unavailable. Please try again in a few seconds.',
        503
      )
    );
  }
  return next();
});

app.use('/api/auth', authRoutes);
app.use('/api/thoughts', thoughtRoutes);
app.use('/api/replies', replyRoutes);
app.use('/api/newsletter', newsletterRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/api/calls', callRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
