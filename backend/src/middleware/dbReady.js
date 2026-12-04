const mongoose = require('mongoose');
const { AppError } = require('./errorHandler');

const DB_READY_WAIT_MS = Number(process.env.DB_READY_WAIT_MS) || 12000;
let pendingDbReadyPromise = null;

/**
 * Waits for an in-progress Mongoose connection handshake to finish (up to DB_READY_WAIT_MS).
 */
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

/**
 * Middleware that ensures MongoDB is connected before serving database-backed routes.
 */
const requireDatabaseReady = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState === 1) {
      return next();
    }

    const ready = await waitForDatabaseReady();
    if (res.writableEnded || req.destroyed || req.aborted) {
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

module.exports = {
  waitForDatabaseReady,
  requireDatabaseReady,
};
