const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { validationResult } = require('express-validator');
const { io: ioClient } = require('socket.io-client');

const app = require('../src/app');
const AuthSession = require('../src/models/AuthSession');
const CallLog = require('../src/models/CallLog');
const Conversation = require('../src/models/Conversation');
const JobApplication = require('../src/models/JobApplication');
const Notification = require('../src/models/Notification');
const Reply = require('../src/models/Reply');
const Thought = require('../src/models/Thought');
const Upload = require('../src/models/Upload');
const User = require('../src/models/User');
const callController = require('../src/controllers/callController');
const { isOriginAllowed } = require('../src/config/cors');
const { errorHandler } = require('../src/middleware/errorHandler');
const { sanitizeForwardedFrom } = require('../src/utils/sanitize');
const sessionManager = require('../src/utils/sessionManager');
const { initSocketServer, closeSocketServer } = require('../src/realtime/socketServer');
const { disconnectSocketsBySid } = require('../src/realtime/ioRegistry');
const {
  listThoughtsRules,
  reactMessageRules,
  sendMessageRules,
  updateProfileRules,
} = require('../src/validators');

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

const requestApp = async (path, { method = 'GET', headers = {}, body = null } = {}) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const runValidationChain = async (rules, reqOverrides = {}) => {
  const req = {
    body: {},
    params: {},
    query: {},
    headers: {},
    ...reqOverrides,
  };

  let capturedError = null;
  for (const middleware of rules) {
    await new Promise((resolve) => {
      middleware(req, {}, (err) => {
        if (err) capturedError = err;
        resolve();
      });
    });
    if (capturedError) break;
  }

  return { req, error: capturedError, result: validationResult(req) };
};

describe('Mobile & Web API Compatibility', () => {
  it('serializes CallLog with additive mobile-compatible alias IDs while preserving original fields', () => {
    const caller = new mongoose.Types.ObjectId();
    const callee = new mongoose.Types.ObjectId();
    const conversation = new mongoose.Types.ObjectId();
    const thought = new mongoose.Types.ObjectId();

    const doc = new CallLog({
      caller,
      callee,
      participants: [caller, callee],
      conversation,
      thought,
      callerName: 'Alice',
      calleeName: 'Dr. Bob',
      callType: 'video',
      status: 'ended',
      durationSeconds: 45,
    });

    const json = doc.toJSON();
    assert.equal(String(json._id), json.id);
    assert.equal(String(json.caller), String(caller));
    assert.equal(json.callerId, String(caller));
    assert.equal(String(json.callee), String(callee));
    assert.equal(json.calleeId, String(callee));
    assert.equal(String(json.conversation), String(conversation));
    assert.equal(json.conversationId, String(conversation));
    assert.equal(String(json.thought), String(thought));
    assert.equal(json.thoughtId, String(thought));
  });

  it('returns paginated call logs from callController.getCalls', async () => {
    const userId = new mongoose.Types.ObjectId();
    const callDoc = new CallLog({
      caller: userId,
      callee: new mongoose.Types.ObjectId(),
      callType: 'audio',
      status: 'ended',
    });

    let capturedSkip = null;
    let capturedLimit = null;

    stubMethod(CallLog, 'find', () => ({
      sort: () => ({
        skip: (skip) => {
          capturedSkip = skip;
          return {
            limit: async (limit) => {
              capturedLimit = limit;
              return [callDoc];
            },
          };
        },
      }),
    }));
    stubMethod(CallLog, 'countDocuments', async () => 25);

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

    await callController.getCalls(
      { user: { _id: userId }, query: { page: '2', limit: '10' } },
      res,
      (err) => {
        throw err;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(capturedSkip, 10);
    assert.equal(capturedLimit, 10);
    assert.equal(res.body.data.calls.length, 1);
    assert.deepEqual(res.body.data.pagination, {
      total: 25,
      page: 2,
      limit: 10,
      totalPages: 3,
    });
  });

  it('allows empty optional filter strings in listThoughtsRules', async () => {
    const { error } = await runValidationChain(listThoughtsRules, {
      query: { page: '', limit: '', status: '', category: '', solverType: '' },
    });
    assert.equal(error, null);
  });

  it('rejects MongoDB operator or dotted keys in reactMessageRules', async () => {
    const convId = '507f1f77bcf86cd799439051';
    const msgId = '507f1f77bcf86cd799439052';

    const dollarRes = await runValidationChain(reactMessageRules, {
      params: { id: convId, messageId: msgId },
      body: { emoji: '$ne' },
    });
    assert.ok(dollarRes.error);
    assert.equal(dollarRes.error.statusCode, 400);

    const dotRes = await runValidationChain(reactMessageRules, {
      params: { id: convId, messageId: msgId },
      body: { emoji: 'a.b' },
    });
    assert.ok(dotRes.error);
    assert.equal(dotRes.error.statusCode, 400);

    const validRes = await runValidationChain(reactMessageRules, {
      params: { id: convId, messageId: msgId },
      body: { emoji: '👍' },
    });
    assert.equal(validRes.error, null);
  });

  it('ignores wildcard * in CLIENT_URL when credentials are enabled and allows native requests without Origin', async () => {
    process.env.CLIENT_URL = '*,https://think-here.vercel.app';
    assert.equal(isOriginAllowed('https://think-here.vercel.app'), true);
    assert.equal(isOriginAllowed('https://untrusted-site.example.com'), false);

    // Native React Native HTTP requests omit the Origin header
    const nativeRes = await requestApp('/health');
    assert.equal(nativeRes.status, 200);
    assert.equal(nativeRes.json.success, true);

    // Vercel website origin is allowed with credentials
    const webRes = await requestApp('/health', {
      headers: { Origin: 'https://think-here.vercel.app' },
    });
    assert.equal(webRes.status, 200);
    assert.equal(webRes.headers.get('access-control-allow-origin'), 'https://think-here.vercel.app');
    assert.equal(webRes.headers.get('access-control-allow-credentials'), 'true');
  });

  it('returns structured JWT_INVALID and JWT_EXPIRED error codes for invalid or expired Bearer tokens', async () => {
    process.env.JWT_SECRET = 'test_secret_key_for_unit_tests_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const invalidRes = await requestApp('/api/auth/me', {
      headers: { Authorization: 'Bearer not.a.valid.jwt' },
    });
    assert.equal(invalidRes.status, 401);
    assert.equal(invalidRes.json.success, false);
    assert.equal(invalidRes.json.data?.code, 'JWT_INVALID');

    const expiredToken = jwt.sign(
      { id: '507f1f77bcf86cd799439011', role: 'client', sid: 'a'.repeat(48) },
      process.env.JWT_SECRET,
      { expiresIn: -10 }
    );
    const expiredRes = await requestApp('/api/auth/me', {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.json.success, false);
    assert.equal(expiredRes.json.data?.code, 'JWT_EXPIRED');
  });

  it('supports both web string and mobile metadata object for forwardedFrom in messages', async () => {
    const convId = '507f1f77bcf86cd799439051';

    // Web string payload
    const webVal = await runValidationChain(sendMessageRules, {
      params: { id: convId },
      body: { text: 'Hello', forwardedFrom: 'Dr. Roy' },
    });
    assert.equal(webVal.error, null);
    assert.equal(sanitizeForwardedFrom('  Dr. Roy  '), 'Dr. Roy');

    // Mobile object payload ({ id, senderName })
    const mobileVal = await runValidationChain(sendMessageRules, {
      params: { id: convId },
      body: {
        text: 'Hello',
        forwardedFrom: { id: '507f1f77bcf86cd799439059', senderName: 'Dr. Roy' },
      },
    });
    assert.equal(mobileVal.error, null);
    assert.deepEqual(
      sanitizeForwardedFrom({
        id: ' 507f1f77bcf86cd799439059 ',
        senderName: ' Dr. Roy ',
        extraMaliciousKey: 'ignored',
      }),
      { id: '507f1f77bcf86cd799439059', senderName: 'Dr. Roy' }
    );

    // Invalid forwardedFrom types are rejected
    const arrayVal = await runValidationChain(sendMessageRules, {
      params: { id: convId },
      body: { text: 'Hello', forwardedFrom: ['Dr. Roy'] },
    });
    assert.ok(arrayVal.error);
    assert.equal(arrayVal.error.statusCode, 400);

    // Schema preserves both string and object shapes
    const conv = new Conversation({
      thought: new mongoose.Types.ObjectId(),
      clientName: 'Asha',
      consultant: new mongoose.Types.ObjectId(),
      consultantName: 'Dr. Roy',
      messages: [
        { senderName: 'Asha', text: 'From web', forwardedFrom: 'Dr. Roy' },
        {
          senderName: 'Asha',
          text: 'From mobile',
          forwardedFrom: { id: 'msg-1', senderName: 'Dr. Roy' },
        },
      ],
    });
    const json = conv.toJSON();
    assert.equal(json.messages[0].forwardedFrom, 'Dr. Roy');
    assert.deepEqual(json.messages[1].forwardedFrom, { id: 'msg-1', senderName: 'Dr. Roy' });
  });

  it('sanitizes non-operational 500 error details in production', () => {
    process.env.NODE_ENV = 'production';
    const captured = { statusCode: 200, body: null };
    const res = {
      status(code) {
        captured.statusCode = code;
        return this;
      },
      json(payload) {
        captured.body = payload;
        return this;
      },
    };

    errorHandler(new Error('mongodb+srv://secret-host/internal failure'), {}, res, () => {});
    assert.equal(captured.statusCode, 500);
    assert.equal(captured.body.success, false);
    assert.equal(captured.body.message, 'Internal server error. Please try again later.');
    assert.equal(captured.body.data, null);
  });

  it('handles full mobile and web HTTP API contracts end-to-end without DB dependency', async () => {
    process.env.JWT_SECRET = 'test_mobile_web_e2e_secret_key_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const userId = new mongoose.Types.ObjectId();
    const sid = 'f'.repeat(48);
    const tabSecret = 'mobile-tab-secret-1234567890';
    const token = jwt.sign({ id: String(userId), role: 'client', sid }, process.env.JWT_SECRET, {
      expiresIn: '7d',
    });

    const userDoc = new User({
      _id: userId,
      name: 'Mobile Client',
      email: 'mobile@example.com',
      mobile: '9876543210',
      password: 'Password123',
      role: 'client',
    });
    userDoc.comparePassword = async (pw) => pw === 'Password123';

    stubMethod(AuthSession, 'create', async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId() }));
    stubMethod(AuthSession, 'findOne', async ({ sid: querySid }) => {
      if (querySid !== sid) return null;
      return {
        _id: new mongoose.Types.ObjectId(),
        sid,
        user: userId,
        tabBound: true,
        tabSecretHash: sessionManager.hashTabSecret(tabSecret),
        isActive: true,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 3600_000),
        lastActivityAt: new Date(),
      };
    });
    stubMethod(AuthSession, 'findOneAndUpdate', async () => ({ sid, user: userId, isActive: false }));

    stubMethod(User, 'findOne', () => ({
      select: async () => userDoc,
    }));
    stubMethod(User, 'findById', async () => userDoc);
    stubMethod(User, 'exists', async () => null);
    stubMethod(User, 'findByIdAndUpdate', async () => userDoc);
    stubMethod(Conversation, 'updateMany', async () => ({}));
    stubMethod(Thought, 'updateMany', async () => ({}));

    // 1. Mobile login without Origin header
    const loginRes = await requestApp('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tab-Secret': tabSecret,
      },
      body: JSON.stringify({
        identifier: 'mobile@example.com',
        password: 'Password123',
        tabSecret,
      }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.success, true);
    assert.ok(loginRes.json.data.token);
    assert.ok(loginRes.json.data.session.sid);
    assert.equal(loginRes.json.data.user.email, 'mobile@example.com');

    // 2. Protected /api/auth/me with mobile auth headers
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    };
    const meRes = await requestApp('/api/auth/me', { headers: authHeaders });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.data.user.name, 'Mobile Client');

    // 3. Profile PATCH /api/auth/me
    const patchRes = await requestApp('/api/auth/me', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ headline: 'Product Founder', location: 'Bengaluru' }),
    });
    assert.equal(patchRes.status, 200);

    // 4. Upload POST /api/uploads and GET /uploads/:id
    const uploadId = new mongoose.Types.ObjectId();
    const sampleBuf = Buffer.from('hello-mobile-attachment');
    stubMethod(Upload, 'create', async (doc) => ({
      _id: uploadId,
      ...doc,
    }));
    stubMethod(Upload, 'findById', async () => ({
      _id: uploadId,
      name: 'note.txt',
      mimeType: 'text/plain',
      data: sampleBuf,
    }));

    const uploadRes = await requestApp('/api/uploads', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'note.txt',
        mimeType: 'text/plain',
        dataBase64: `data:text/plain;base64,${sampleBuf.toString('base64')}`,
      }),
    });
    assert.equal(uploadRes.status, 201);
    assert.equal(uploadRes.json.data.upload.url, `/uploads/${uploadId}`);

    const downloadRes = await requestApp(`/uploads/${uploadId}`);
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.text, 'hello-mobile-attachment');

    // 5. Jobs state & apply
    stubMethod(JobApplication, 'find', () => ({
      sort: async () => [],
    }));
    stubMethod(JobApplication, 'aggregate', async () => []);
    const jobsRes = await requestApp('/api/jobs/state', { headers: authHeaders });
    assert.equal(jobsRes.status, 200);
    assert.deepEqual(jobsRes.json.data.savedJobIds, []);

    // 6. Notifications & Calls ICE servers
    stubMethod(Notification, 'find', () => ({
      sort: () => ({
        limit: async () => [],
      }),
    }));
    const notifRes = await requestApp('/api/notifications', { headers: authHeaders });
    assert.equal(notifRes.status, 200);
    assert.deepEqual(notifRes.json.data.notifications, []);

    const iceRes = await requestApp('/api/calls/ice-servers', { headers: authHeaders });
    assert.equal(iceRes.status, 200);
    assert.ok(Array.isArray(iceRes.json.data.iceServers));

    // 7. Logout
    const logoutRes = await requestApp('/api/auth/logout', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sid, token, tabSecret, reason: 'manual_logout' }),
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.json.data.revoked, true);
  });

  it('serves CORS preflight headers and methods for web and localhost origins', async () => {
    for (const origin of ['https://thinkhere.vercel.app', 'http://localhost:5173']) {
      const preflight = await requestApp('/api/auth/me', {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'PATCH',
          'Access-Control-Request-Headers': 'Authorization, Content-Type, X-Tab-Secret, X-Session-Id',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
      assert.equal(preflight.headers.get('access-control-max-age'), '86400');
      const methods = (preflight.headers.get('access-control-allow-methods') || '').toUpperCase();
      for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']) {
        assert.ok(methods.includes(method), `Expected ${method} in Allow-Methods: ${methods}`);
      }
      const allowedHeaders = (
        preflight.headers.get('access-control-allow-headers') || ''
      ).toLowerCase();
      for (const hdr of ['authorization', 'content-type', 'x-tab-secret', 'x-session-id']) {
        assert.ok(allowedHeaders.includes(hdr), `Expected ${hdr} in Allow-Headers: ${allowedHeaders}`);
      }
    }
  });

  it('validates and persists all 16 PATCH /api/auth/me profile fields including numeric assessmentScore', async () => {
    process.env.JWT_SECRET = 'test_profile_fields_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const userId = new mongoose.Types.ObjectId();
    const sid = 'e'.repeat(48);
    const tabSecret = 'profile-tab-secret-1234567890';
    const token = jwt.sign({ id: String(userId), role: 'consultant', sid }, process.env.JWT_SECRET);

    const userDoc = new User({
      _id: userId,
      name: 'Dr. Roy',
      email: 'roy@example.com',
      role: 'consultant',
    });

    let capturedUpdate = null;
    stubMethod(AuthSession, 'findOne', async () => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: userId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(tabSecret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', async () => userDoc);
    stubMethod(User, 'findByIdAndUpdate', async (_id, update) => {
      capturedUpdate = update;
      return { ...userDoc.toJSON(), ...update.$set };
    });
    stubMethod(Conversation, 'updateMany', async () => ({}));
    stubMethod(Thought, 'updateMany', async () => ({}));

    const payload = {
      avatar: '/uploads/507f1f77bcf86cd799439099',
      headline: 'Principal Strategist',
      bio: 'Helping teams ship resilient products.',
      location: 'Remote',
      hourlyRate: '200',
      skills: ['Strategy', 'Architecture'],
      services: [{ title: '1:1 Audit', price: 200, duration: '60 min' }],
      experience: [{ company: 'Acme', role: 'Lead', period: '2020-2025', description: 'Led eng' }],
      education: [{ school: 'IIT', degree: 'B.Tech', year: '2018' }],
      certifications: ['AWS SA'],
      portfolio: [{ title: 'Scale-up', description: '10x throughput', tag: 'System', link: 'https://example.com' }],
      preferences: { inPlatformMasking: false, timerAlerts: true, emailNotifications: false },
      resumeProfile: { summary: '10+ years experience', years: 10 },
      assessmentPassed: true,
      assessmentScore: 94,
      isVerified: true,
    };

    const valResult = await runValidationChain(updateProfileRules, { body: payload });
    assert.equal(valResult.error, null);
    assert.equal(valResult.req.body.assessmentScore, '94');

    const patchRes = await requestApp('/api/auth/me', {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Tab-Secret': tabSecret,
        'X-Session-Id': sid,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.success, true);
    assert.equal(capturedUpdate.$set.avatar, payload.avatar);
    assert.equal(capturedUpdate.$set.headline, payload.headline);
    assert.equal(capturedUpdate.$set.bio, payload.bio);
    assert.equal(capturedUpdate.$set.location, payload.location);
    assert.equal(capturedUpdate.$set.hourlyRate, '200');
    assert.deepEqual(capturedUpdate.$set.skills, ['Strategy', 'Architecture']);
    assert.equal(capturedUpdate.$set.services.length, 1);
    assert.equal(capturedUpdate.$set.experience.length, 1);
    assert.equal(capturedUpdate.$set.education.length, 1);
    assert.deepEqual(capturedUpdate.$set.certifications, ['AWS SA']);
    assert.equal(capturedUpdate.$set.portfolio.length, 1);
    assert.deepEqual(capturedUpdate.$set.preferences, payload.preferences);
    assert.deepEqual(capturedUpdate.$set.resumeProfile, payload.resumeProfile);
    assert.equal(capturedUpdate.$set.assessmentPassed, true);
    assert.equal(capturedUpdate.$set.assessmentScore, '94');
    assert.equal(capturedUpdate.$set.isVerified, true);
  });

  it('supports up to 5 MB base64 uploads and rejects oversized uploads with 413', async () => {
    process.env.JWT_SECRET = 'test_upload_limit_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const userId = new mongoose.Types.ObjectId();
    const sid = '9'.repeat(48);
    const tabSecret = 'upload-tab-secret-1234567890';
    const token = jwt.sign({ id: String(userId), role: 'user', sid }, process.env.JWT_SECRET);

    stubMethod(AuthSession, 'findOne', async () => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: userId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(tabSecret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', async () => ({ _id: userId, name: 'Uploader', role: 'user' }));
    stubMethod(Upload, 'create', async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));

    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    };

    // Exact 5 MB binary payload (~6.67 MB base64) fits inside 10 MB express.json limit
    const fiveMbBuffer = Buffer.alloc(5 * 1024 * 1024, 65);
    const okRes = await requestApp('/api/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'exact-5mb.bin',
        mimeType: 'application/octet-stream',
        dataBase64: fiveMbBuffer.toString('base64'),
      }),
    });
    assert.equal(okRes.status, 201);
    assert.equal(okRes.json.success, true);
    assert.ok(okRes.json.data.upload.url.startsWith('/uploads/'));

    // 5 MB + 1 byte is rejected with 413
    const overFiveMbBuffer = Buffer.alloc(5 * 1024 * 1024 + 1, 65);
    const tooLargeRes = await requestApp('/api/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'over-5mb.bin',
        mimeType: 'application/octet-stream',
        dataBase64: overFiveMbBuffer.toString('base64'),
      }),
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal(tooLargeRes.json.success, false);
  });

  it('relays presence, conversation:join, typing, and session:revoked over Socket.IO without cookies', async () => {
    process.env.JWT_SECRET = 'test_socket_events_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const clientSid = '7'.repeat(48);
    const consultantSid = '8'.repeat(48);
    const clientSecret = 'client-socket-secret-1234567890';
    const consultantSecret = 'consultant-socket-secret-1234567';

    const clientToken = jwt.sign({ id: String(clientId), role: 'user', sid: clientSid }, process.env.JWT_SECRET);
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    stubMethod(AuthSession, 'findOne', async ({ sid }) => {
      if (sid === clientSid) {
        return {
          _id: new mongoose.Types.ObjectId(),
          sid: clientSid,
          user: clientId,
          tabBound: true,
          tabSecretHash: sessionManager.hashTabSecret(clientSecret),
          isActive: true,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 60000),
          lastActivityAt: new Date(),
        };
      }
      if (sid === consultantSid) {
        return {
          _id: new mongoose.Types.ObjectId(),
          sid: consultantSid,
          user: consultantId,
          tabBound: true,
          tabSecretHash: sessionManager.hashTabSecret(consultantSecret),
          isActive: true,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 60000),
          lastActivityAt: new Date(),
        };
      }
      return null;
    });
    stubMethod(User, 'findById', (id) => {
      const resolveUser = async () => {
        if (String(id) === String(clientId)) return { _id: clientId, name: 'Asha', role: 'user' };
        if (String(id) === String(consultantId)) {
          return { _id: consultantId, name: 'Dr. Roy', role: 'consultant' };
        }
        return null;
      };
      const promise = resolveUser();
      promise.select = async () => resolveUser();
      return promise;
    });
    stubMethod(Conversation, 'find', () => ({
      select: () => ({
        lean: async () => [{ _id: convId, client: clientId, consultant: consultantId }],
      }),
    }));
    stubMethod(Conversation, 'findById', () => ({
      select: async () => ({ _id: convId, client: clientId, consultant: consultantId }),
    }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => [],
    }));
    stubMethod(CallLog, 'findOne', async () => null);

    const server = http.createServer(app);
    const io = initSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    let clientSocket;
    let consultantSocket;
    try {
      clientSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: clientToken, sid: clientSid, tabSecret: clientSecret },
        reconnection: false,
      });

      const snapshotPromise = new Promise((resolve) => clientSocket.once('presence:snapshot', resolve));
      await new Promise((resolve) => clientSocket.once('connect', resolve));
      const snapshot = await snapshotPromise;
      assert.deepEqual(snapshot.onlineUserIds, []);

      const presenceOnlinePromise = new Promise((resolve) =>
        clientSocket.once('presence:update', resolve)
      );

      consultantSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: consultantSecret },
        reconnection: false,
      });
      const consultantSnapshotPromise = new Promise((resolve) =>
        consultantSocket.once('presence:snapshot', resolve)
      );
      await new Promise((resolve) => consultantSocket.once('connect', resolve));
      await consultantSnapshotPromise;

      const onlineEvent = await presenceOnlinePromise;
      assert.deepEqual(onlineEvent, { userId: String(consultantId), online: true });

      const joinAck = await new Promise((resolve) =>
        clientSocket.emit('conversation:join', { conversationId: String(convId) }, resolve)
      );
      assert.equal(joinAck.success, true);
      assert.equal(joinAck.data.joined, true);

      const typingStartPromise = new Promise((resolve) =>
        consultantSocket.once('typing:start', resolve)
      );
      clientSocket.emit('typing:start', { conversationId: String(convId) });
      const typingStart = await typingStartPromise;
      assert.equal(typingStart.conversationId, String(convId));
      assert.equal(typingStart.userId, String(clientId));

      const typingStopPromise = new Promise((resolve) =>
        consultantSocket.once('typing:stop', resolve)
      );
      clientSocket.emit('typing:stop', { conversationId: String(convId) });
      const typingStop = await typingStopPromise;
      assert.equal(typingStop.conversationId, String(convId));

      const revokedPromise = new Promise((resolve) =>
        clientSocket.once('session:revoked', resolve)
      );
      disconnectSocketsBySid(clientSid, 'manual_logout');
      const revokedPayload = await revokedPromise;
      assert.equal(revokedPayload.reason, 'manual_logout');
    } finally {
      if (clientSocket) clientSocket.disconnect();
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps side effects non-blocking on thought/reply/status endpoints and uses lean() on read routes', async () => {
    process.env.JWT_SECRET = 'test_nonblocking_lean_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const consultantId = new mongoose.Types.ObjectId();
    const clientId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const replyId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const sid = 'a'.repeat(48);
    const tabSecret = 'perf-tab-secret-1234567890';
    const token = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid },
      process.env.JWT_SECRET
    );

    stubMethod(AuthSession, 'findOne', async () => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: consultantId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(tabSecret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', (id) => {
      const resolveUser = async () => ({
        _id: consultantId,
        name: 'Dr. Roy',
        email: 'roy@example.com',
        role: 'consultant',
        avatar: '',
      });
      if (String(id) === String(clientId)) {
        const clientPromise = Promise.resolve({
          _id: clientId,
          name: 'Asha',
          email: 'asha@example.com',
          role: 'user',
          preferences: { emailNotifications: true },
        });
        clientPromise.select = () => ({ lean: async () => clientPromise });
        return clientPromise;
      }
      const p = resolveUser();
      p.select = () => ({ lean: async () => p });
      return p;
    });

    // Simulate slow preferred-consultant lookup & slow secondary updates to verify HTTP responses return immediately
    let slowUserLookupResolved = false;
    stubMethod(User, 'findOne', () => ({
      select: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            slowUserLookupResolved = true;
            resolve(null);
          }, 150);
        }),
    }));
    stubMethod(Notification, 'create', async (doc) => ({
      _id: new mongoose.Types.ObjectId(),
      ...doc,
    }));
    stubMethod(Thought, 'create', async (payload) => ({
      _id: thoughtId,
      ...payload,
      populate: async () => {},
    }));

    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    };

    const createRes = await requestApp('/api/thoughts', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Latency check',
        message: 'Testing non-blocking submit.',
        tags: ['business', 'Requested: Dr. Slow'],
      }),
    });
    assert.equal(createRes.status, 201);
    assert.ok(createRes.json.data.thought);
    assert.equal(slowUserLookupResolved, false);

    // Verify POST /api/thoughts/:id/replies returns 201 without awaiting email or Conversation.updateOne
    const thoughtDoc = {
      _id: thoughtId,
      user: clientId,
      name: 'Asha',
      email: 'asha@example.com',
      title: 'Latency check',
      message: 'Testing non-blocking submit.',
      status: 'pending',
      assignedConsultant: null,
      async save() {
        return this;
      },
      async populate() {
        return this;
      },
    };
    stubMethod(Thought, 'findById', async () => thoughtDoc);
    stubMethod(Reply, 'create', async (payload) => ({
      _id: replyId,
      ...payload,
      async populate() {
        return this;
      },
    }));
    stubMethod(
      Conversation,
      'updateOne',
      () => new Promise((resolve) => setTimeout(() => resolve({ modifiedCount: 1 }), 150))
    );

    const replyRes = await requestApp(`/api/thoughts/${thoughtId}/replies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Here is an instant response.' }),
    });
    assert.equal(replyRes.status, 201);
    assert.ok(replyRes.json.data.reply);
    assert.ok(replyRes.json.data.thought);

    // Verify PATCH /api/thoughts/:id/status returns 200 without awaiting Conversation.updateOne
    const statusRes = await requestApp(`/api/thoughts/${thoughtId}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'resolved' }),
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.data.thought.status, 'resolved');

    // Verify .lean() is invoked on GET /api/thoughts, /api/thoughts/my, /api/conversations, /api/notifications, /api/auth/consultants
    let thoughtLeanCalled = 0;
    stubMethod(Thought, 'find', () => ({
      sort: () => ({
        skip: () => ({
          limit: () => ({
            select: () => ({
              populate: () => ({
                lean: async () => {
                  thoughtLeanCalled += 1;
                  return [{ _id: thoughtId, title: 'T1', __v: 0 }];
                },
              }),
            }),
          }),
        }),
      }),
    }));
    stubMethod(Thought, 'countDocuments', async () => 1);

    const thoughtsRes = await requestApp('/api/thoughts', { headers });
    assert.equal(thoughtsRes.status, 200);
    assert.equal(thoughtsRes.json.data.thoughts.length, 1);
    assert.equal(thoughtsRes.json.data.thoughts[0].id, String(thoughtId));

    const myThoughtsRes = await requestApp('/api/thoughts/my', { headers });
    assert.equal(myThoughtsRes.status, 200);
    assert.equal(myThoughtsRes.json.data.thoughts.length, 1);
    assert.equal(thoughtLeanCalled, 2);

    let convLeanCalled = false;
    stubMethod(Conversation, 'find', () => ({
      select: () => ({
        sort: () => ({
          populate: () => ({
            lean: async () => {
              convLeanCalled = true;
              return [{ _id: convId, client: clientId, consultant: consultantId, messages: [], __v: 0 }];
            },
          }),
        }),
      }),
    }));
    const convRes = await requestApp('/api/conversations', { headers });
    assert.equal(convRes.status, 200);
    assert.equal(convLeanCalled, true);
    assert.equal(convRes.json.data.conversations.length, 1);

    let notifLeanCalled = false;
    stubMethod(Notification, 'find', () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => {
              notifLeanCalled = true;
              return [{ _id: new mongoose.Types.ObjectId(), recipient: consultantId, isRead: false, __v: 0 }];
            },
          }),
        }),
      }),
    }));
    const notifRes = await requestApp('/api/notifications', { headers });
    assert.equal(notifRes.status, 200);
    assert.equal(notifLeanCalled, true);
    assert.equal(notifRes.json.data.notifications.length, 1);

    let consultantsLeanCalled = false;
    stubMethod(User, 'find', () => ({
      select: () => ({
        sort: () => ({
          lean: async () => {
            consultantsLeanCalled = true;
            return [{ _id: consultantId, name: 'Dr. Roy', isVerified: true }];
          },
        }),
      }),
    }));
    const consultantsRes = await requestApp('/api/auth/consultants', { headers });
    assert.equal(consultantsRes.status, 200);
    assert.equal(consultantsLeanCalled, true);
    assert.equal(consultantsRes.json.data.consultants.length, 1);
  });
});
