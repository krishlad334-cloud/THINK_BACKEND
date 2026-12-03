const jwt = require('jsonwebtoken');
const { AppError } = require('./errorHandler');

const extractBearerToken = (req) => {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
};

const buildUserFromToken = (decoded) => ({
  _id: decoded.id,
  id: decoded.id,
  role: decoded.role || 'user',
});

const protect = (req, _res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      return next(new AppError('Authentication required. Please log in.', 401));
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return next(new AppError('Server JWT configuration error.', 500));
    }

    const decoded = jwt.verify(token, secret);
    req.user = buildUserFromToken(decoded);
    return next();
  } catch (err) {
    return next(err);
  }
};

const optionalProtect = (req, _res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token || !process.env.JWT_SECRET) {
      return next();
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = buildUserFromToken(decoded);
    return next();
  } catch (_err) {
    return next();
  }
};

const restrictTo = (...roles) => {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }

    const effectiveRole = req.user.role === 'client' ? 'user' : req.user.role;
    const isAllowed = roles.includes(req.user.role) || roles.includes(effectiveRole);

    if (!isAllowed) {
      return next(new AppError('You do not have permission to perform this action.', 403));
    }

    return next();
  };
};

module.exports = {
  protect,
  optionalProtect,
  restrictTo,
};
