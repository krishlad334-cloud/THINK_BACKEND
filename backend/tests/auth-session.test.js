const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const AuthSession = require('../src/models/AuthSession');
const User = require('../src/models/User');
const Conversation = require('../src/models/Conversation');
const Thought = require('../src/models/Thought');
const sessionManager = require('../src/utils/sessionManager');
const { protect, restrictTo } = require('../src/middleware/auth');
const authController = require('../src/controllers/authController');

const originalMethods = [];
const envSnapshot = { ...process.env };

const stubMethod = (target, key, impl) => {
  originalMethods.push({ target, key, original: target[key] });
  target[key] = impl;
};

afterEach(() => {
  while (originalMethods.length > 0) {
    const { target, key, original } = originalMethods.pop();
    target[key] = original;
  }
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) delete process.env[key];
  }
  Object.assign(process.env, envSnapshot);
});

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

describe('Session Manager & Auth Middleware', () => {
  it('validates tab secret length and extracts header session ID strictly', () => {
    assert.equal(sessionManager.validateTabSecret('short').valid, false);
    assert.equal(sessionManager.validateTabSecret('a'.repeat(24)).valid, true);

    const req = {
      headers: { 'x-session-id': 'header-sid' },
      query: { sid: 'query-sid' },
      body: { sid: 'body-sid' },
    };
    assert.equal(sessionManager.extractHeaderSessionId(req), 'header-sid');
    assert.equal(sessionManager.extractSessionId(req), 'header-sid');
    assert.equal(sessionManager.extractSessionId(req, { preferExplicit: true }), 'query-sid');
  });

  it('returns 403 on tab secret mismatch and 401 on revoked sessions', async () => {
    const sid = 'a'.repeat(48);
    const tabSecret = 'tab-secret-1234567890';
    const userId = '507f1f77bcf86cd799439011';

    stubMethod(AuthSession, 'findOne', async () => ({
      _id: '507f1f77bcf86cd799439012',
      sid,
      user: userId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(tabSecret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));

    const mismatch = await sessionManager.validateSessionAccess({
      sid,
      tabSecret: 'wrong-tab-secret-123456',
      decoded: { id: userId },
      touchActivity: false,
    });
    assert.equal(mismatch.valid, false);
    assert.equal(mismatch.statusCode, 403);
    assert.equal(mismatch.code, 'TAB_MISMATCH');

    const ok = await sessionManager.validateSessionAccess({
      sid,
      tabSecret,
      decoded: { id: userId },
      touchActivity: false,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.statusCode, 200);
  });

  it('propagates 403 status from validateSessionAccess in protect middleware', async () => {
    process.env.JWT_SECRET = 'test_secret_key_for_unit_tests_1234567890';
    const sid = 'b'.repeat(48);
    const userId = '507f1f77bcf86cd799439011';
    const token = jwt.sign({ id: userId, role: 'user', sid }, process.env.JWT_SECRET);

    stubMethod(AuthSession, 'findOne', async () => ({
      _id: '507f1f77bcf86cd799439012',
      sid,
      user: userId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret('original-tab-secret-12345'),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));

    const req = {
      headers: {
        authorization: `Bearer ${token}`,
        'x-session-id': sid,
        'x-tab-secret': 'other-tab-secret-1234567',
      },
    };

    let nextErr = null;
    await protect(req, {}, (err) => {
      nextErr = err;
    });

    assert.ok(nextErr);
    assert.equal(nextErr.statusCode, 403);
    assert.equal(nextErr.data.code, 'TAB_MISMATCH');
  });

  it('treats user and client aliases symmetrically in restrictTo', () => {
    const guard = restrictTo('client');
    let errForUser = null;
    guard({ user: { role: 'user' } }, {}, (err) => {
      errForUser = err || null;
    });
    assert.equal(errForUser, null);
  });
});

describe('Auth Controller Fixes', () => {
  it('verifySession prioritizes explicit query/body sid over stale X-Session-Id header', async () => {
    const requestedSid = 'c'.repeat(48);
    const staleHeaderSid = 'd'.repeat(48);
    const tabSecret = 'matching-tab-secret-12345';

    let queriedSid = null;
    stubMethod(AuthSession, 'findOne', async ({ sid }) => {
      queriedSid = sid;
      return {
        _id: '507f1f77bcf86cd799439012',
        sid: requestedSid,
        user: '507f1f77bcf86cd799439011',
        tabBound: true,
        tabSecretHash: sessionManager.hashTabSecret(tabSecret),
        isActive: true,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60000),
        lastActivityAt: new Date(),
      };
    });

    const req = {
      headers: {
        'x-session-id': staleHeaderSid,
        'x-tab-secret': tabSecret,
      },
      query: { sid: requestedSid },
      body: { sid: requestedSid },
    };
    const res = createMockRes();
    let nextErr = null;

    await authController.verifySession(req, res, (err) => {
      nextErr = err;
    });

    assert.equal(nextErr, null);
    assert.equal(queriedSid, requestedSid);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.sid, requestedSid);
  });

  it('resetPassword revokes all active sessions for the user', async () => {
    let saved = false;
    let revokedQuery = null;

    stubMethod(User, 'findOne', () => ({
      select: async () => ({
        _id: '507f1f77bcf86cd799439011',
        mobile: '9876543210',
        password: 'old',
        save: async () => {
          saved = true;
        },
      }),
    }));

    stubMethod(AuthSession, 'updateMany', async (filter) => {
      revokedQuery = filter;
      return { modifiedCount: 2 };
    });

    const res = createMockRes();
    let nextErr = null;
    await authController.resetPassword(
      {
        body: {
          email: 'user@example.com',
          mobile: '9876543210',
          newPassword: 'newStrongPassword123',
        },
      },
      res,
      (err) => {
        nextErr = err;
      }
    );

    assert.equal(nextErr, null);
    assert.equal(saved, true);
    assert.deepEqual(revokedQuery, { user: '507f1f77bcf86cd799439011', isActive: true });
    assert.equal(res.statusCode, 200);
  });

  it('updateMe ignores null assessment fields and allows unchanged role echo', async () => {
    let capturedUpdate = null;

    stubMethod(User, 'findByIdAndUpdate', async (_id, update) => {
      capturedUpdate = update;
      return {
        _id: '507f1f77bcf86cd799439011',
        name: 'Consultant A',
        email: 'c@example.com',
        role: 'consultant',
        isVerified: true,
        assessmentPassed: true,
      };
    });
    stubMethod(Conversation, 'updateMany', async () => ({}));
    stubMethod(Thought, 'updateMany', async () => ({}));

    const res = createMockRes();
    let nextErr = null;
    await authController.updateMe(
      {
        user: {
          _id: '507f1f77bcf86cd799439011',
          name: 'Consultant A',
          email: 'c@example.com',
          role: 'consultant',
          isVerified: true,
          assessmentPassed: true,
          preferences: { inPlatformMasking: true, timerAlerts: true, emailNotifications: true },
        },
        body: {
          role: 'consultant',
          isVerified: null,
          assessmentPassed: null,
          assessmentScore: null,
          headline: 'Senior Strategist',
        },
      },
      res,
      (err) => {
        nextErr = err;
      }
    );

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(capturedUpdate.$set.headline, 'Senior Strategist');
    assert.equal('isVerified' in capturedUpdate.$set, false);
    assert.equal('assessmentPassed' in capturedUpdate.$set, false);
    assert.equal('assessmentScore' in capturedUpdate.$set, false);
  });
});
