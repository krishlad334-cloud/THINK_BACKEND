class AppError extends Error {
  constructor(message, statusCode = 500, data = null) {
    super(message);
    this.statusCode = statusCode;
    this.data = data;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

const notFoundHandler = (req, _res, next) => {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404));
};

const errorHandler = (err, _req, res, _next) => {
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || 'Internal server error';
  let data = err.data || null;

  if (err.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Invalid JSON payload.';
  }

  if (err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request payload exceeds the maximum allowed size.';
  }

  if (err.name === 'CastError') {
    statusCode = 400;
    message = `Invalid ${err.path}: ${err.value}`;
  }

  if (err.code === 11000) {
    statusCode = 409;
    const fields = Object.keys(err.keyValue || err.keyPattern || {});
    const field = fields[0] || 'field';
    message = `A record with that ${field} already exists.`;
  }

  if (err.code === 13297) {
    statusCode = 500;
    message = 'Database configuration error: existing database name casing mismatch.';
  }

  if (err.name === 'ValidationError') {
    statusCode = 400;
    const errors = Object.values(err.errors || {}).map((e) => ({
      field: e.path,
      message: e.message,
    }));
    message = errors.map((e) => e.message).join('. ') || 'Validation failed';
    data = { errors };
  }

  if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid authentication token. Please log in again.';
    data = data || { code: 'JWT_INVALID' };
  }

  if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Your authentication token has expired. Please log in again.';
    data = data || { code: 'JWT_EXPIRED' };
  }

  if (typeof message === 'string' && message.startsWith('CORS policy:')) {
    statusCode = 403;
  }

  if (statusCode >= 500) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[Server Error]', err.message);
      if (!err.isOperational) {
        message = 'Internal server error. Please try again later.';
        data = null;
      }
    } else {
      console.error('[Server Error]', err);
    }
  }

  return res.status(statusCode).json({
    success: false,
    message,
    data,
  });
};

module.exports = {
  AppError,
  notFoundHandler,
  errorHandler,
};
