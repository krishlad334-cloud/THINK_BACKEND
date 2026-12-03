const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

// Load environment variables before requiring the app and database config
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

const express = require('express');
const cors = require('cors');
const mainApp = require('./app');
const connectDB = require('../config/db');

const PORT = Number(process.env.PORT) || 5000;
const HOST = '0.0.0.0';

const app = express();

// Middleware
app.use(
  cors({
    origin: 'http://localhost:5173',
  })
);

app.use(express.json());

// Health check route
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Backend connected successfully!',
  });
});

// Existing application routes and middleware
app.use(mainApp);

const jwtSecret = String(process.env.JWT_SECRET || '').trim();

if (!jwtSecret) {
  console.error(
    'FATAL: JWT_SECRET is not set in environment variables. Set JWT_SECRET before starting the server.'
  );
  process.exit(1);
}

if (jwtSecret.startsWith('replace_with_')) {
  console.error(
    'FATAL: JWT_SECRET still uses an example placeholder. Set a strong random JWT_SECRET before starting the server.'
  );
  process.exit(1);
}

if (process.env.NODE_ENV === 'production' && jwtSecret.length < 32) {
  console.warn(
    'WARNING: JWT_SECRET is shorter than 32 characters in production. Rotate it to a 64+ character random secret.'
  );
}

let server;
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

const shutdown = (signal, exitCode = 0) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\nReceived ${signal}. Shutting down gracefully...`);

  if (server) {
    const forceTimer = setTimeout(() => {
      process.exit(exitCode);
    }, 5000);

    forceTimer.unref();

    server.close(() => {
      clearTimeout(forceTimer);
      console.log('HTTP server closed.');
      process.exit(exitCode);
    });

    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  } else {
    process.exit(exitCode);
  }
};

// Start backend after MongoDB connection
const startServer = async () => {
  try {
    await connectDB();

    console.log('MongoDB Atlas Connected Successfully!');

    server = app.listen(PORT, HOST, () => {
      console.log(
        `OverThink backend listening on http://${HOST}:${PORT} (${process.env.NODE_ENV || 'development'})`
      );

      console.log(`Local access: http://localhost:${PORT}`);
      console.log(`Health check: http://localhost:${PORT}/api/health`);

      if (process.env.NODE_ENV !== 'production') {
        getLanAddresses().forEach((ip) => {
          console.log(`LAN / Mobile access: http://${ip}:${PORT}`);
        });
      }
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
  } catch (error) {
    console.error('FATAL: Backend startup failed:', error.message);
    process.exit(1);
  }
};

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Promise Rejection:', err?.message || err);
  shutdown('unhandledRejection', 1);
});

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

startServer();