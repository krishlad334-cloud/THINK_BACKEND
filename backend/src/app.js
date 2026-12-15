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
const userRoutes = require('./routes/userRoutes');
const aiRoutes = require('./routes/aiRoutes');
const { getTranscribeStatus } = require('./controllers/aiController');
const { getTranscribeProviderStatus } = require('./services/aiTranscribeService');
const { getUploadById } = require('./controllers/uploadController');
const { corsOptions } = require('./config/cors');
const { requireDatabaseReady } = require('./middleware/dbReady');
const { apiLimiter } = require('./middleware/rateLimiters');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { idParamRule } = require('./validators');
const { sendResponse } = require('./utils/response');

const app = express();

const DB_STATUS_MAP = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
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

  return sendResponse(res, 200, 'OverThink API is running.', {
    status: 'ok',
    database: DB_STATUS_MAP[dbReadyState] || 'unknown',
    dbReady: dbReadyState === 1,
    dbName: dbReadyState === 1 ? mongoose.connection.name : null,
    aiTranscribe: getTranscribeProviderStatus(),
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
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

if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));
app.use(express.text({ type: 'text/plain', limit: '32kb' }));

app.get('/health', lightweightHealthHandler);
app.get('/api/health', apiHealthHandler);
app.get('/api/ai/transcribe/status', apiLimiter, getTranscribeStatus);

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
app.use('/api/users', userRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api', notFoundHandler);

// Direct asset URLs like /uploads/<id> in addition to /api/uploads/<id>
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
