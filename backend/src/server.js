const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

const mongoose = require('mongoose');
const connectDB = require('./config/db');
const app = require('./app');

const PORT = Number(process.env.PORT) || 5000;
const HOST = '0.0.0.0';
const DB_MAX_RETRIES = 5;
const DB_RETRY_DELAY_MS = 5000;

const rawMongoUri = connectDB.getRawMongoUri();
const mongoUri = connectDB.getMongoUri();
if (!mongoUri) {
  console.error('FATAL: MONGO_URI (or MONGODB_URI) is not set in environment variables. Set MONGO_URI before starting the server.');
  process.exit(1);
}

if (!/^mongodb(?:\+srv)?:\/\//i.test(mongoUri)) {
  console.error('FATAL: MONGO_URI must start with "mongodb://" or "mongodb+srv://". Check your environment configuration.');
  process.exit(1);
}

if (/<username>|<password>|<cluster-host>|%3Cusername%3E|%3Cpassword%3E|%3Ccluster-host%3E/i.test(rawMongoUri)) {
  console.error('FATAL: MONGO_URI still contains placeholder text (<username>, <password>, or <cluster-host>). Replace placeholders and URL-encode special characters like @ -> %40.');
  process.exit(1);
}

const jwtSecret = String(process.env.JWT_SECRET || '').trim();
if (!jwtSecret) {
  console.error('FATAL: JWT_SECRET is not set in environment variables. Set JWT_SECRET before starting the server.');
  process.exit(1);
}

if (jwtSecret.startsWith('replace_with_')) {
  console.error('FATAL: JWT_SECRET still uses an example placeholder. Set a strong random JWT_SECRET before starting the server.');
  process.exit(1);
}

if (process.env.NODE_ENV === 'production' && jwtSecret.length < 32) {
  console.warn('WARNING: JWT_SECRET is shorter than 32 characters in production. Rotate it to a 64+ character random secret.');
}

let server;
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

const connectWithRetry = async (attempt = 1) => {
  if (isShuttingDown) return;

  try {
    await connectDB({ exitOnFailure: false });
  } catch (err) {
    const misconfiguredRenderLocalhost =
      Boolean(process.env.RENDER) && connectDB.isLocalMongoUri(connectDB.getMongoUri());

    if (misconfiguredRenderLocalhost || attempt >= DB_MAX_RETRIES) {
      const reason = misconfiguredRenderLocalhost
        ? `MongoDB URI points to localhost on Render (${err.message}).`
        : `MongoDB connection failed after ${DB_MAX_RETRIES} attempts (${err.message}).`;
      console.error(`${reason} Exiting so the process manager can restart.`);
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

const closeDatabase = async () => {
  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
      console.log('MongoDB connection closed.');
    }
  } catch (err) {
    console.error('Error closing MongoDB connection:', err.message);
  }
};

const shutdown = async (signal, exitCode = 0) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  console.log(`\nReceived ${signal}. Shutting down gracefully...`);
  if (server) {
    const forceTimer = setTimeout(() => {
      closeDatabase().finally(() => process.exit(exitCode));
    }, 5000);
    forceTimer.unref();

    server.close(async () => {
      clearTimeout(forceTimer);
      console.log('HTTP server closed.');
      await closeDatabase();
      process.exit(exitCode);
    });
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  } else {
    await closeDatabase();
    process.exit(exitCode);
  }
};

const startServer = () => {
  server = app.listen(PORT, HOST, () => {
    console.log(
      `OverThink backend listening on http://${HOST}:${PORT} (${process.env.NODE_ENV || 'development'})`
    );
    console.log(`Local access: http://localhost:${PORT}`);
    if (process.env.NODE_ENV !== 'production') {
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
