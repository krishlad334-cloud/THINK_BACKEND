const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { validationResult } = require('express-validator');

const app = require('../src/app');
const CallLog = require('../src/models/CallLog');
const callController = require('../src/controllers/callController');
const { isOriginAllowed } = require('../src/config/cors');
const { listThoughtsRules, reactMessageRules } = require('../src/validators');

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
});
