const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');

const app = require('../src/app');
const CallLog = require('../src/models/CallLog');
const Notification = require('../src/models/Notification');
const Upload = require('../src/models/Upload');
const Thought = require('../src/models/Thought');
const Conversation = require('../src/models/Conversation');
const callController = require('../src/controllers/callController');
const notificationController = require('../src/controllers/notificationController');
const uploadController = require('../src/controllers/uploadController');
const thoughtController = require('../src/controllers/thoughtController');
const { sendEmail } = require('../src/utils/sendEmail');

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

const createMockRes = () => {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    setHeader(key, val) {
      headers[key.toLowerCase()] = val;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
};

describe('Express App Routes & Middleware', () => {
  it('serves /, /health, /api/health, and 404 JSON responses cleanly', async () => {
    const rootRes = await requestApp('/');
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.json.success, true);

    const healthRes = await requestApp('/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.data.status, 'ok');

    const apiHealthRes = await requestApp('/api/health');
    assert.equal(apiHealthRes.status, 200);
    assert.equal(apiHealthRes.json.data.dbReady, false);

    // Non-API 404
    const notFoundRes = await requestApp('/unknown-route');
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.json.success, false);
  });

  it('returns 503 for DB-dependent /api routes when MongoDB is disconnected', async () => {
    assert.equal(mongoose.connection.readyState, 0);
    const res = await requestApp('/api/auth/consultants');
    assert.equal(res.status, 503);
    assert.match(res.json.message, /Database is connecting or unavailable/);
  });

  it('blocks disallowed CORS origins with 403 and invalid JSON with 400', async () => {
    const corsRes = await requestApp('/health', {
      headers: { Origin: 'https://malicious.example.org' },
    });
    assert.equal(corsRes.status, 403);

    const badJsonRes = await requestApp('/health', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.match(badJsonRes.json.message, /Invalid JSON payload/);
  });
});

describe('Controller Bug Fixes', () => {
  it('callController.endCall uses elapsed time when durationSeconds is null', async () => {
    const startedAt = new Date(Date.now() - 12000);
    const mockCall = {
      _id: '507f1f77bcf86cd799439021',
      caller: '507f1f77bcf86cd799439011',
      startedAt,
      status: 'active',
      durationSeconds: 0,
      async save() {
        return this;
      },
    };
    stubMethod(CallLog, 'findOne', async () => mockCall);

    const res = createMockRes();
    let nextErr = null;
    await callController.endCall(
      {
        params: { id: mockCall._id },
        user: { _id: mockCall.caller },
        body: { durationSeconds: null },
      },
      res,
      (err) => {
        nextErr = err;
      }
    );

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.ok(mockCall.durationSeconds >= 10);
  });

  it('notificationController tracks per-user readBy on role broadcast notifications', async () => {
    const consultantA = new mongoose.Types.ObjectId();
    const consultantB = new mongoose.Types.ObjectId();
    const broadcastId = new mongoose.Types.ObjectId();

    const broadcastDoc = {
      _id: broadcastId,
      recipient: null,
      recipientRole: 'consultant',
      title: 'New Thought',
      message: 'Help needed',
      isRead: false,
      readBy: [consultantA],
      toJSON() {
        return {
          _id: this._id,
          recipient: this.recipient,
          recipientRole: this.recipientRole,
          title: this.title,
          message: this.message,
          isRead: this.isRead,
        };
      },
    };

    stubMethod(Notification, 'find', () => ({
      sort: () => ({
        limit: async () => [broadcastDoc],
      }),
    }));

    const resA = createMockRes();
    await notificationController.getNotifications({ user: { _id: consultantA, role: 'consultant' } }, resA, () => {});
    assert.equal(resA.body.data.notifications[0].isRead, true);

    const resB = createMockRes();
    await notificationController.getNotifications({ user: { _id: consultantB, role: 'consultant' } }, resB, () => {});
    assert.equal(resB.body.data.notifications[0].isRead, false);
  });

  it('uploadController safely serves active script/SVG files as attachment octet-stream', async () => {
    stubMethod(Upload, 'findById', async () => ({
      _id: '507f1f77bcf86cd799439031',
      name: 'payload.js',
      mimeType: 'application/javascript',
      data: Buffer.from('alert(1)'),
    }));

    const res = createMockRes();
    await uploadController.getUploadById({ params: { id: '507f1f77bcf86cd799439031' } }, res, () => {});

    assert.equal(res.headers['content-type'], 'application/octet-stream');
    assert.match(res.headers['content-disposition'], /^attachment;/);
  });

  it('thoughtController.acceptThought rolls back thought claim when conversation creation fails', async () => {
    const thoughtId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    let rollbackUpdate = null;

    stubMethod(Thought, 'findById', async () => ({
      _id: thoughtId,
      status: 'pending',
      assignedConsultant: null,
    }));
    stubMethod(Conversation, 'findOne', () => ({
      populate: async () => null,
    }));
    stubMethod(Thought, 'findOneAndUpdate', () => ({
      populate: async () => ({
        _id: thoughtId,
        name: 'Client',
        email: 'client@example.com',
        message: 'Need help',
        user: { _id: new mongoose.Types.ObjectId(), avatar: '' },
      }),
    }));
    stubMethod(Conversation, 'create', async () => {
      throw new Error('Simulated DB write error');
    });
    stubMethod(Thought, 'updateOne', async (filter, update) => {
      rollbackUpdate = { filter, update };
      return {};
    });

    let nextErr = null;
    await thoughtController.acceptThought(
      {
        params: { id: String(thoughtId) },
        user: { _id: consultantId, name: 'Consultant', role: 'consultant' },
      },
      createMockRes(),
      (err) => {
        nextErr = err;
      }
    );

    assert.ok(nextErr);
    assert.match(nextErr.message, /Simulated DB write error/);
    assert.equal(rollbackUpdate.update.$set.status, 'pending');
    assert.equal(rollbackUpdate.update.$set.assignedConsultant, null);
  });

  it('sendEmail treats placeholder @example.com EMAIL_FROM as unconfigured for Resend', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_123456';
    process.env.EMAIL_FROM = 'OverThink <no-reply@example.com>';

    const result = await sendEmail({
      to: 'user@domain.com',
      subject: 'Test',
      text: 'Hello',
      html: '<p>Hello</p>',
    });

    assert.equal(result.sent, false);
    assert.equal(result.skipped, true);
  });
});
