const http = require('http');
const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

// Load environment variables before requiring config, database, or Express app
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

const app = require('./app');
const connectDB = require('./config/db');
const { validateStartupEnv } = require('./config/env');
const { initSocketServer, closeSocketServer } = require('./realtime/socketServer');

const DB_MAX_RETRIES = 5;
const DB_RETRY_DELAY_MS = 5000;

let startupConfig;
try {
  startupConfig = validateStartupEnv();
  connectDB.validateMongoConfig();
} catch (err) {
  console.error('FATAL:', err.message);
  process.exit(1);
}

const { port: PORT, host: HOST, nodeEnv } = startupConfig;

let server;
let ioServer = null;
let retryTimer = null;
let isShuttingDown = false;

const getLanAddresses = () => {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  Object.values(interfaces).forEach((entries) => {
    (entries || []).forEach((info) => {
      if (info && info.family === 'IPv4' && !info.internal) {
        addresses.push(info.address);
      }
    });
  });

  return addresses;
};

const shutdown = async (signal, exitCode = 0) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  console.log(`\nReceived ${signal}. Shutting down gracefully...`);

  await closeSocketServer(ioServer).catch(() => {});
  ioServer = null;

  if (server) {
    const forceTimer = setTimeout(() => {
      connectDB.closeDB().finally(() => process.exit(exitCode));
    }, 5000);

    forceTimer.unref();

    server.close(async () => {
      clearTimeout(forceTimer);
      console.log('HTTP server closed.');
      await connectDB.closeDB();
      process.exit(exitCode);
    });

    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  } else {
    await connectDB.closeDB();
    process.exit(exitCode);
  }
};

const connectWithRetry = async (attempt = 1) => {
  if (isShuttingDown) return;

  try {
    await connectDB({ exitOnFailure: false });
  } catch (err) {
    if (attempt >= DB_MAX_RETRIES) {
      console.error(
        `FATAL: MongoDB connection failed after ${DB_MAX_RETRIES} attempts (${err.message}). Exiting.`
      );
      await shutdown('DB_RETRY_EXHAUSTED', 1);
      return;
    }

    console.warn(
      `MongoDB connection attempt ${attempt}/${DB_MAX_RETRIES} failed. Retrying in ${DB_RETRY_DELAY_MS / 1000}s...`
    );
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connectWithRetry(attempt + 1);
    }, DB_RETRY_DELAY_MS);
  }
};

const startServer = () => {
  server = http.createServer(app);
  ioServer = initSocketServer(server);

  server.listen(PORT, HOST, () => {
    console.log(`OverThink backend listening on http://${HOST}:${PORT} (${nodeEnv})`);
    console.log(`Local access: http://localhost:${PORT}`);
    console.log(`Health check: http://localhost:${PORT}/api/health`);
    console.log(`Socket.IO signaling ready on ws://localhost:${PORT}`);

    if (nodeEnv !== 'production') {
      getLanAddresses().forEach((ip) => {
        console.log(`LAN / Mobile access: http://${ip}:${PORT}`);
      });
    }

    connectWithRetry();
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `FATAL: Port ${PORT} is already in use. Stop the existing server on port ${PORT} or set a different PORT in backend/.env.`
      );
    } else {
      console.error('HTTP server error:', err.message);
    }

    process.exit(1);
  });
};

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Promise Rejection:', err?.message || err);
  shutdown('unhandledRejection', 1);
});

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

startServer();
