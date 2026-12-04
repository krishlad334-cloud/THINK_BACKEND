const crypto = require('crypto');
const AuthSession = require('../models/AuthSession');

const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVITY_TOUCH_INTERVAL_MS = 60 * 1000;

const maskId = (val) => {
  const str = String(val || '').trim();
  if (!str) return 'none';
  if (str.length <= 10) return `${str.slice(0, 3)}***`;
  return `${str.slice(0, 6)}...${str.slice(-4)}`;
};

const shouldLogSessionDebug = (isFailure = false) => {
  if (process.env.DEBUG_SESSION === 'false') return false;
  if (process.env.DEBUG_SESSION === 'true') return true;
  if (isFailure) return true;
  return process.env.NODE_ENV !== 'production';
};

const logSessionDebug = (event, details = {}, { isFailure = false } = {}) => {
  if (!shouldLogSessionDebug(isFailure)) return;

  const safeDetails = { ...details };
  if (safeDetails.sid) safeDetails.sid = maskId(safeDetails.sid);
  if (safeDetails.headerSid) safeDetails.headerSid = maskId(safeDetails.headerSid);
  if (safeDetails.userId) safeDetails.userId = String(safeDetails.userId);

  const prefix = isFailure ? '[SessionDebug:BLOCKED]' : '[SessionDebug]';
  if (isFailure) {
    console.warn(prefix, event, JSON.stringify(safeDetails));
  } else {
    console.info(prefix, event, JSON.stringify(safeDetails));
  }
};

const hashTabSecret = (rawSecret) => {
  const clean = String(rawSecret || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex');
};

const generateSessionId = () => crypto.randomBytes(24).toString('hex');

const parseDurationMs = (rawValue, fallbackMs = DEFAULT_SESSION_TTL_MS) => {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
    return rawValue;
  }

  const trimmed = String(rawValue || '').trim();
  if (!trimmed) return fallbackMs;

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/i);
  if (!match) return fallbackMs;

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  };

  return Math.max(60 * 1000, Math.round(amount * (multipliers[unit] || 1000)));
};

const validateTabSecret = (tabSecret) => {
  const cleanSecret = String(tabSecret || '').trim();
  if (cleanSecret && (cleanSecret.length < 16 || cleanSecret.length > 256)) {
    return {
      valid: false,
      cleanSecret,
      error: {
        statusCode: 400,
        code: 'INVALID_TAB_SECRET',
        message: 'Invalid browser tab session token.',
      },
    };
  }
  return { valid: true, cleanSecret, error: null };
};

const extractTabSecret = (req) => {
  const headerVal = req.headers?.['x-tab-secret'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  const bodyVal = req.body && typeof req.body === 'object' ? req.body.tabSecret : null;
  if (typeof bodyVal === 'string' && bodyVal.trim()) {
    return bodyVal.trim();
  }
  return null;
};

const extractHeaderSessionId = (req) => {
  const headerVal = req.headers?.['x-session-id'];
  return typeof headerVal === 'string' && headerVal.trim() ? headerVal.trim() : null;
};

const extractSessionId = (req, { preferExplicit = false } = {}) => {
  const headerVal = extractHeaderSessionId(req);
  const queryVal = typeof req.query?.sid === 'string' && req.query.sid.trim() ? req.query.sid.trim() : null;
  const bodyVal =
    req.body && typeof req.body === 'object' && typeof req.body.sid === 'string' && req.body.sid.trim()
      ? req.body.sid.trim()
      : null;

  if (preferExplicit) {
    return queryVal || bodyVal || headerVal || null;
  }
  return headerVal || queryVal || bodyVal || null;
};

const createAuthSession = async ({ userId, req, tabSecret }) => {
  const secretCheck = validateTabSecret(tabSecret);
  if (!secretCheck.valid) {
    return { error: secretCheck.error };
  }

  const sid = generateSessionId();
  const ttlMs = parseDurationMs(
    process.env.SESSION_TTL || process.env.JWT_EXPIRES_IN,
    DEFAULT_SESSION_TTL_MS
  );
  const expiresAt = new Date(Date.now() + ttlMs);
  const tabSecretHash = secretCheck.cleanSecret ? hashTabSecret(secretCheck.cleanSecret) : null;

  const session = await AuthSession.create({
    sid,
    user: userId,
    tabSecretHash,
    tabBound: Boolean(tabSecretHash),
    isActive: true,
    lastActivityAt: new Date(),
    userAgent: String(req.headers?.['user-agent'] || '').slice(0, 512),
    createdIp: String(req.ip || req.socket?.remoteAddress || '').slice(0, 120),
    expiresAt,
  });

  logSessionDebug('SESSION_CREATED', {
    sid: session.sid,
    userId,
    tabBound: session.tabBound,
    expiresAt: session.expiresAt.toISOString(),
  });

  return { session, sid: session.sid, expiresAt: session.expiresAt };
};

const validateSessionAccess = async ({
  sid,
  tabSecret,
  headerSid = null,
  decoded = null,
  touchActivity = true,
}) => {
  const cleanSid = String(sid || '').trim();

  if (!cleanSid || !/^[a-f0-9]{16,128}$/i.test(cleanSid)) {
    logSessionDebug('VALIDATE_FAILED', { sid: cleanSid, code: 'INVALID_SESSION_ID' }, { isFailure: true });
    return {
      valid: false,
      statusCode: 401,
      code: 'INVALID_SESSION_ID',
      message: 'Session link is invalid. Please sign in again.',
    };
  }

  if (headerSid && headerSid !== cleanSid) {
    logSessionDebug(
      'VALIDATE_FAILED',
      { sid: cleanSid, headerSid, code: 'SESSION_ID_MISMATCH' },
      { isFailure: true }
    );
    return {
      valid: false,
      statusCode: 401,
      code: 'SESSION_ID_MISMATCH',
      message: 'Session identifier mismatch. Please sign in again.',
    };
  }

  const session = await AuthSession.findOne({ sid: cleanSid });

  if (!session) {
    logSessionDebug('VALIDATE_FAILED', { sid: cleanSid, code: 'SESSION_NOT_FOUND' }, { isFailure: true });
    return {
      valid: false,
      statusCode: 401,
      code: 'SESSION_NOT_FOUND',
      message: 'Session not found or expired. Please sign in again.',
    };
  }

  if (!session.isActive || session.revokedAt) {
    logSessionDebug(
      'VALIDATE_FAILED',
      { sid: cleanSid, code: 'SESSION_REVOKED', reason: session.revokedReason },
      { isFailure: true }
    );
    return {
      valid: false,
      statusCode: 401,
      code: 'SESSION_REVOKED',
      message: 'Your session has ended. Please sign in again.',
    };
  }

  if (session.expiresAt <= new Date()) {
    logSessionDebug('VALIDATE_FAILED', { sid: cleanSid, code: 'SESSION_EXPIRED' }, { isFailure: true });
    return {
      valid: false,
      statusCode: 401,
      code: 'SESSION_EXPIRED',
      message: 'Your session has expired. Please sign in again.',
    };
  }

  if (decoded && String(session.user) !== String(decoded.id)) {
    logSessionDebug(
      'VALIDATE_FAILED',
      { sid: cleanSid, userId: decoded.id, code: 'SESSION_USER_MISMATCH' },
      { isFailure: true }
    );
    return {
      valid: false,
      statusCode: 401,
      code: 'SESSION_USER_MISMATCH',
      message: 'Session ownership mismatch. Please sign in again.',
    };
  }

  if (session.tabBound && session.tabSecretHash) {
    const cleanSecret = String(tabSecret || '').trim();
    if (!cleanSecret) {
      logSessionDebug('VALIDATE_FAILED', { sid: cleanSid, code: 'MISSING_TAB_SECRET' }, { isFailure: true });
      return {
        valid: false,
        statusCode: 403,
        code: 'MISSING_TAB_SECRET',
        message: 'This workspace link is locked to the original browser tab and cannot run in another tab or browser.',
      };
    }

    if (hashTabSecret(cleanSecret) !== session.tabSecretHash) {
      logSessionDebug('VALIDATE_FAILED', { sid: cleanSid, code: 'TAB_MISMATCH' }, { isFailure: true });
      return {
        valid: false,
        statusCode: 403,
        code: 'TAB_MISMATCH',
        message: 'Link validation failed: this link belongs to another browser tab or browser.',
      };
    }
  }

  if (touchActivity && Date.now() - new Date(session.lastActivityAt || 0).getTime() > ACTIVITY_TOUCH_INTERVAL_MS) {
    AuthSession.updateOne({ _id: session._id }, { $set: { lastActivityAt: new Date() } }).catch(() => {});
  }

  return {
    valid: true,
    statusCode: 200,
    code: 'SESSION_VALID',
    message: 'Session is valid.',
    session,
  };
};

const revokeAuthSession = async (sessionOrSid, reason = 'manual_logout') => {
  const sid = typeof sessionOrSid === 'string' ? sessionOrSid : sessionOrSid?.sid;
  if (!sid) return null;

  const cleanReason = String(reason || 'manual_logout').trim().slice(0, 80);
  const updated = await AuthSession.findOneAndUpdate(
    { sid, isActive: true },
    {
      $set: {
        isActive: false,
        revokedAt: new Date(),
        revokedReason: cleanReason,
      },
    },
    { returnDocument: 'after' }
  );

  if (updated) {
    logSessionDebug('SESSION_REVOKED', {
      sid: updated.sid,
      userId: updated.user,
      reason: cleanReason,
    });
  }

  return updated;
};

const revokeAllUserSessions = async (userId, reason = 'password_reset') => {
  if (!userId) return 0;
  const cleanReason = String(reason || 'password_reset').trim().slice(0, 80);
  const result = await AuthSession.updateMany(
    { user: userId, isActive: true },
    {
      $set: {
        isActive: false,
        revokedAt: new Date(),
        revokedReason: cleanReason,
      },
    }
  );
  return result.modifiedCount || 0;
};

module.exports = {
  maskId,
  logSessionDebug,
  hashTabSecret,
  generateSessionId,
  parseDurationMs,
  validateTabSecret,
  extractTabSecret,
  extractHeaderSessionId,
  extractSessionId,
  createAuthSession,
  validateSessionAccess,
  revokeAuthSession,
  revokeAllUserSessions,
};
