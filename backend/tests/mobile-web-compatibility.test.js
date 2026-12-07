const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { validationResult } = require('express-validator');

const app = require('../src/app');
const AuthSession = require('../src/models/AuthSession');
const CallLog = require('../src/models/CallLog');
const Conversation = require('../src/models/Conversation');
const JobApplication = require('../src/models/JobApplication');
const Notification = require('../src/models/Notification');
const Thought = require('../src/models/Thought');
const Upload = require('../src/models/Upload');
const User = require('../src/models/User');
const callController = require('../src/controllers/callController');
const { isOriginAllowed } = require('../src/config/cors');
const { errorHandler } = require('../src/middleware/errorHandler');
const { sanitizeForwardedFrom } = require('../src/utils/sanitize');
const sessionManager = require('../src/utils/sessionManager');
const { listThoughtsRules, reactMessageRules, sendMessageRules } = require('../src/validators');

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
});
