const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { AppError } = require('./errorHandler');
const {
  extractHeaderSessionId,
  extractTabSecret,
  logSessionDebug,
  validateSessionAccess,
} = require('../utils/sessionManager');

const extractBearerToken = (req) => {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
};

const resolveSessionFromCredentials = async ({
  token,
  headerSid = null,
  tabSecret = null,
  touchActivity = true,
}) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AppError('Server JWT configuration error.', 500);
  }

  const decoded = jwt.verify(token, secret);

  if (!decoded?.sid) {
    if (process.env.ALLOW_LEGACY_STATELESS_JWT === 'true') {
      const legacyUser = await User.findById(decoded.id);
      return legacyUser ? { user: legacyUser, session: null, decoded } : null;
    }
    logSessionDebug(
      'PROTECT_FAILED',
      { userId: decoded?.id, code: 'LEGACY_TOKEN_INVALIDATED' },
      { isFailure: true }
    );
    throw new AppError('Session upgrade required. Please sign in again.', 401, {
      code: 'LEGACY_TOKEN_INVALIDATED',
    });
  }

  const validation = await validateSessionAccess({
    sid: decoded.sid,
    tabSecret,
    headerSid,
    decoded,
    touchActivity,
  });

  if (!validation.valid) {
    throw new AppError(validation.message, validation.statusCode || 401, {
      code: validation.code,
    });
  }

  const user = await User.findById(decoded.id);
  if (!user) {
    throw new AppError('User belonging to this token no longer exists.', 401, {
      code: 'USER_NOT_FOUND',
    });
  }

  return { user, session: validation.session, decoded };
};

const resolveAuthenticatedSession = async (req, token) =>
  resolveSessionFromCredentials({
    token,
    headerSid: extractHeaderSessionId(req),
    tabSecret: extractTabSecret(req),
    touchActivity: true,
  });

const protect = async (req, _res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      return next(
        new AppError('Authentication required. Please log in.', 401, {
          code: 'MISSING_AUTH_TOKEN',
        })
      );
    }

    const resolved = await resolveAuthenticatedSession(req, token);
    if (!resolved) {
      return next(
        new AppError('User belonging to this token no longer exists.', 401, {
          code: 'USER_NOT_FOUND',
        })
      );
    }

    req.user = resolved.user;
    req.authSession = resolved.session;
    return next();
  } catch (err) {
    return next(err);
  }
};

const optionalProtect = async (req, _res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token || !process.env.JWT_SECRET) {
      return next();
    }

    const resolved = await resolveAuthenticatedSession(req, token);
    if (resolved?.user) {
      req.user = resolved.user;
      req.authSession = resolved.session;
    }

    return next();
  } catch (_err) {
    return next();
  }
};

const normalizeRoleAlias = (role) => (role === 'client' ? 'user' : role);

const restrictTo = (...roles) => {
  const normalizedAllowed = roles.map(normalizeRoleAlias);
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }

    const effectiveRole = normalizeRoleAlias(req.user.role);
    const isAllowed =
      roles.includes(req.user.role) || normalizedAllowed.includes(effectiveRole);

    if (!isAllowed) {
      return next(new AppError('You do not have permission to perform this action.', 403));
    }

    return next();
  };
};

module.exports = {
  extractBearerToken,
  resolveSessionFromCredentials,
  protect,
  optionalProtect,
  restrictTo,
};
