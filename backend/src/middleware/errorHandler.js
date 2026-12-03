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

const notImplementedHandler = (feature = 'This endpoint') => (_req, _res, next) => {
  next(
    new AppError(
      `${feature} is not connected to a database yet. Set up a fresh database to enable it.`,
      501
    )
  );
};

const errorHandler = (err, _req, res, _next) => {
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || 'Internal server error';
  const data = err.data || null;

  if (err.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Invalid JSON payload.';
  }

  if (err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request payload exceeds the maximum allowed size.';
  }

  if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid authentication token. Please log in again.';
  }

  if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Your authentication token has expired. Please log in again.';
  }

  if (typeof message === 'string' && message.startsWith('CORS policy:')) {
    statusCode = 403;
  }

  if (statusCode >= 500 && statusCode !== 501) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[Server Error]', err.message);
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
  notImplementedHandler,
  errorHandler,
};
