const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const app = require('../src/app');
const AuthSession = require('../src/models/AuthSession');
const CallLog = require('../src/models/CallLog');
const Conversation = require('../src/models/Conversation');
const Notification = require('../src/models/Notification');
const Upload = require('../src/models/Upload');
const User = require('../src/models/User');
const sessionManager = require('../src/utils/sessionManager');
const callService = require('../src/services/callService');
const callController = require('../src/controllers/callController');
const { EXPO_PUSH_URL, dispatchPushNotification } = require('../src/services/pushService');
const { initSocketServer, closeSocketServer } = require('../src/realtime/socketServer');

const originalMethods = [];
const envSnapshot = { ...process.env };

const stubMethod = (target, key, impl) => {
  originalMethods.push({ target, key, original: target[key] });
  target[key] = impl;
};

afterEach(() => {
  callService.clearAllCallTimers();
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

const wrapDoc = (data) => ({
  ...data,
  toJSON() {
    const clone = { ...this };
    delete clone.toJSON;
    delete clone.save;
    return clone;
  },
  async save() {
    return this;
  },
});

const waitForSocketEvent = (socket, eventName, timeoutMs = 4000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event '${eventName}'`));
    }, timeoutMs);
    socket.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });

const emitWithAck = (socket, eventName, payload) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ack on '${eventName}'`));
    }, 4000);
    socket.emit(eventName, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });

describe('Voice Notes & Audio Uploads (POST /api/uploads)', () => {
  it('accepts standard audio MIME types and extensions and returns { id, name, url, type, size }', async () => {
    process.env.JWT_SECRET = 'test_audio_upload_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const userId = new mongoose.Types.ObjectId();
    const sid = '1'.repeat(48);
    const tabSecret = 'audio-upload-secret-1234567890';
    const token = jwt.sign({ id: String(userId), role: 'client', sid }, process.env.JWT_SECRET);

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
    stubMethod(User, 'findById', async () => ({ _id: userId, name: 'Voice User', role: 'client' }));

    let createdCount = 0;
    stubMethod(Upload, 'create', async (doc) => {
      createdCount += 1;
      return { _id: new mongoose.Types.ObjectId(), ...doc };
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    };

    const cases = [
      { name: 'voice.m4a', mimeType: 'audio/m4a', expectedType: 'audio' },
      { name: 'voice.m4a', mimeType: 'audio/x-m4a', expectedType: 'audio' },
      { name: 'voice.mp4', mimeType: 'audio/mp4', expectedType: 'audio' },
      { name: 'voice.webm', mimeType: 'audio/webm;codecs=opus', expectedType: 'audio' },
      { name: 'voice.ogg', mimeType: 'audio/ogg', expectedType: 'audio' },
      { name: 'voice.mp3', mimeType: 'audio/mpeg', expectedType: 'audio' },
      { name: 'fallback-note.m4a', mimeType: 'application/octet-stream', expectedType: 'audio' },
      { name: 'fallback-note.ogg', mimeType: null, expectedType: 'audio' },
    ];

    const sampleBase64 = Buffer.from('fake-audio-payload').toString('base64');

    for (const tc of cases) {
      const res = await requestApp('/api/uploads', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: tc.name,
          mimeType: tc.mimeType,
          dataBase64: sampleBase64,
        }),
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.success, true);
      assert.equal(res.json.data.type, tc.expectedType);
      assert.equal(res.json.data.name, tc.name);
      assert.ok(res.json.data.id);
      assert.ok(res.json.data.url.startsWith('/uploads/'));
      assert.ok(res.json.data.size);
      assert.equal(res.json.data.upload.type, tc.expectedType);
    }

    assert.equal(createdCount, cases.length);
  });
});

describe('Push Notification Tokens & Safe Dispatcher', () => {
  it('registers and removes push tokens via /api/users/push-token and omits them from User JSON', async () => {
    process.env.JWT_SECRET = 'test_push_token_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const userId = new mongoose.Types.ObjectId();
    const sid = '2'.repeat(48);
    const tabSecret = 'push-token-tab-secret-1234567890';
    const token = jwt.sign({ id: String(userId), role: 'user', sid }, process.env.JWT_SECRET);

    const userDoc = new User({
      _id: userId,
      name: 'Mobile User',
      email: 'push@example.com',
      password: 'Password123',
      role: 'user',
      pushTokens: [
        { token: 'ExponentPushToken[old]', platform: 'android', provider: 'expo' },
      ],
      fcmTokens: ['fcm-old'],
    });
    const safeJson = userDoc.toJSON();
    assert.equal(safeJson.pushTokens, undefined);
    assert.equal(safeJson.fcmTokens, undefined);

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

    let pulledFilter = null;
    let pushedPayload = null;
    let removedUpdate = null;

    stubMethod(User, 'updateOne', async (_filter, update) => {
      pulledFilter = update;
      return { modifiedCount: 1 };
    });
    stubMethod(User, 'findByIdAndUpdate', async (_id, update) => {
      if (update.$push) pushedPayload = update;
      if (update.$pull) removedUpdate = update;
      return userDoc;
    });

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    };

    const postRes = await requestApp('/api/users/push-token', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        token: 'ExponentPushToken[abc123]',
        platform: 'android',
      }),
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.json.data.registered, true);
    assert.equal(postRes.json.data.provider, 'expo');
    assert.deepEqual(pulledFilter, { $pull: { pushTokens: { token: 'ExponentPushToken[abc123]' } } });
    assert.equal(pushedPayload.$push.pushTokens.$each[0].token, 'ExponentPushToken[abc123]');

    const delRes = await requestApp('/api/users/push-token', {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ token: 'ExponentPushToken[abc123]' }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.data.removed, true);
    assert.deepEqual(removedUpdate, {
      $pull: {
        pushTokens: { token: 'ExponentPushToken[abc123]' },
        fcmTokens: 'ExponentPushToken[abc123]',
      },
    });
  });

  it('dispatches Expo push notifications silently for offline users and skips when unconfigured', async () => {
    const userId = new mongoose.Types.ObjectId();
    const sentPayloads = [];

    stubMethod(User, 'findById', () => ({
      select: async () => ({
        _id: userId,
        pushTokens: [{ token: 'ExponentPushToken[xyz789]', platform: 'ios', provider: 'expo' }],
        fcmTokens: [],
      }),
    }));

    stubMethod(global, 'fetch', async (url, opts) => {
      sentPayloads.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200 };
    });

    const res = await dispatchPushNotification({
      userId,
      title: 'Incoming Video Call',
      body: 'Client is calling you',
      priority: 'high',
      channelId: 'calls',
      data: { callId: 'c1', conversationId: 'conv1', callType: 'video' },
    });

    assert.equal(res.skipped, false);
    assert.equal(res.expoSent, 1);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].url, EXPO_PUSH_URL);
    assert.equal(sentPayloads[0].body[0].priority, 'high');
    assert.equal(sentPayloads[0].body[0].data.callId, 'c1');

    // Fails silently if fetch rejects
    stubMethod(global, 'fetch', async () => {
      throw new Error('Network unreachable');
    });
    const errRes = await dispatchPushNotification({
      userId,
      title: 'Test',
      body: 'Offline error test',
    });
    assert.equal(errRes.expoSent, 0);
  });
});

describe('Call History & call:invite / call:signal / Offline Unavailable Contract', () => {
  it('stores and returns normalized call history fields on POST /api/calls and GET /api/calls', async () => {
    process.env.JWT_SECRET = 'test_call_history_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const callId = new mongoose.Types.ObjectId();

    const sid = '3'.repeat(48);
    const tabSecret = 'call-history-secret-1234567890';
    const token = jwt.sign({ id: String(clientId), role: 'user', sid }, process.env.JWT_SECRET);

    stubMethod(AuthSession, 'findOne', async () => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: clientId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(tabSecret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', (id) => {
      const resolve = async () => {
        if (String(id) === String(clientId)) return { _id: clientId, name: 'Client', role: 'user' };
        if (String(id) === String(consultantId)) {
          return { _id: consultantId, name: 'Consultant', role: 'consultant' };
        }
        return null;
      };
      const p = resolve();
      p.select = async () => resolve();
      return p;
    });
    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      consultant: consultantId,
    }));
    stubMethod(Conversation, 'findByIdAndUpdate', (_id, update) => ({
      populate: async () => ({
        _id: convId,
        client: clientId,
        consultant: consultantId,
        messages: [update.$push.messages],
      }),
    }));
    stubMethod(Notification, 'create', async (doc) => doc);

    const storedCalls = [];
    stubMethod(CallLog, 'create', async (payload) => {
      const doc = new CallLog({
        _id: callId,
        ...payload,
        createdAt: new Date(),
      });
      storedCalls.push(doc);
      return doc;
    });
    stubMethod(CallLog, 'find', () => ({
      sort: () => ({
        skip: () => ({
          limit: async () => storedCalls,
        }),
      }),
    }));
    stubMethod(CallLog, 'countDocuments', async () => storedCalls.length);

    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    };

    const postRes = await requestApp('/api/calls', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        conversationId: String(convId),
        callType: 'audio',
        status: 'ended',
        durationSeconds: 75,
        reason: 'completed',
      }),
    });
    assert.equal(postRes.status, 201);
    assert.equal(postRes.json.data.callId, String(callId));
    assert.equal(postRes.json.data.conversationId, String(convId));
    assert.equal(postRes.json.data.thoughtId, String(thoughtId));
    assert.equal(postRes.json.data.callerId, String(clientId));
    assert.equal(postRes.json.data.calleeId, String(consultantId));
    assert.equal(postRes.json.data.callType, 'audio');
    assert.equal(postRes.json.data.status, 'ended');
    assert.equal(postRes.json.data.durationSeconds, 75);
    assert.ok(postRes.json.data.createdAt);

    const getRes = await requestApp(`/api/calls?conversationId=${convId}`, { headers });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.data.calls.length, 1);
    const item = getRes.json.data.calls[0];
    assert.equal(item.conversationId, String(convId));
    assert.equal(item.thoughtId, String(thoughtId));
    assert.equal(item.callerId, String(clientId));
    assert.equal(item.calleeId, String(consultantId));
    assert.equal(item.callType, 'audio');
    assert.equal(item.status, 'ended');
    assert.equal(item.durationSeconds, 75);
    assert.ok(item.createdAt);
  });

  it('supports call:invite, call:signal (offer/answer/candidate/renegotiate), and offline unavailable push state', async () => {
    process.env.JWT_SECRET = 'test_call_invite_signal_secret_1234567890';

    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const call1Id = new mongoose.Types.ObjectId();
    const call2Id = new mongoose.Types.ObjectId();

    const clientSid = '4'.repeat(48);
    const consultantSid = '5'.repeat(48);
    const secret = 'invite-signal-secret-1234567890';

    const clientToken = jwt.sign({ id: String(clientId), role: 'user', sid: clientSid }, process.env.JWT_SECRET);
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    const calls = [];
    let counter = 0;

    stubMethod(AuthSession, 'findOne', async ({ sid }) => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: sid === clientSid ? clientId : consultantId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(secret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', (id) => {
      const resolveUser = async () => {
        if (String(id) === String(clientId)) return { _id: clientId, name: 'Client', role: 'user', avatar: '' };
        if (String(id) === String(consultantId)) {
          return {
            _id: consultantId,
            name: 'Consultant',
            role: 'consultant',
            avatar: '',
            pushTokens: [{ token: 'ExponentPushToken[offline-callee]', platform: 'android', provider: 'expo' }],
          };
        }
        return null;
      };
      const p = resolveUser();
      p.select = async () => resolveUser();
      return p;
    });
    stubMethod(Conversation, 'find', () => ({
      select: () => ({ lean: async () => [] }),
    }));
    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      consultant: consultantId,
    }));
    stubMethod(Conversation, 'findByIdAndUpdate', (_id, update) => ({
      populate: async () => ({
        _id: convId,
        client: clientId,
        consultant: consultantId,
        messages: [update.$push.messages],
      }),
    }));
    stubMethod(Notification, 'create', async (doc) => doc);
    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
    stubMethod(CallLog, 'updateOne', async () => ({ modifiedCount: 1 }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => calls.filter((c) => ['ringing', 'active'].includes(c.status)),
    }));
    stubMethod(CallLog, 'findOne', (query) => {
      const resolveMatch = async () => {
        if (query?.status?.$in) {
          const statuses = query.status.$in;
          const targetId = String(query.$or?.[0]?.caller || '');
          return (
            calls.find(
              (c) =>
                statuses.includes(c.status) &&
                (String(c.caller) === targetId || String(c.callee) === targetId)
            ) || null
          );
        }
        if (query?._id) return calls.find((c) => String(c._id) === String(query._id)) || null;
        return null;
      };
      const p = resolveMatch();
      p.sort = () => resolveMatch();
      return p;
    });
    stubMethod(CallLog, 'findById', async (id) => calls.find((c) => String(c._id) === String(id)) || null);
    stubMethod(CallLog, 'create', async (payload) => {
      counter += 1;
      const id = counter === 1 ? call1Id : call2Id;
      const doc = wrapDoc({ _id: id, callId: String(id), ...payload });
      calls.push(doc);
      return doc;
    });
    stubMethod(CallLog, 'findOneAndUpdate', async (filter, update) => {
      const match = calls.find((c) => String(c._id) === String(filter._id) && c.status === filter.status);
      if (!match) return null;
      Object.assign(match, update.$set);
      return match;
    });

    const pushRequests = [];
    stubMethod(global, 'fetch', async (url, opts) => {
      if (String(url) === EXPO_PUSH_URL) {
        pushRequests.push(JSON.parse(opts.body));
      }
      return { ok: true, status: 200 };
    });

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
        auth: { token: clientToken, sid: clientSid, tabSecret: secret },
        reconnection: false,
      });
      await waitForSocketEvent(clientSocket, 'connect');

      // 1. Offline callee triggers call:unavailable + high-priority Expo push notification
      const unavailablePromise = waitForSocketEvent(clientSocket, 'call:unavailable');
      const offlineInviteAck = await emitWithAck(clientSocket, 'call:invite', {
        conversationId: String(convId),
        callType: 'video',
      });
      assert.equal(offlineInviteAck.success, true);
      assert.equal(offlineInviteAck.callId, String(call1Id));
      assert.equal(offlineInviteAck.callerId, String(clientId));
      assert.equal(offlineInviteAck.calleeId, String(consultantId));
      assert.equal(offlineInviteAck.conversationId, String(convId));
      assert.equal(offlineInviteAck.thoughtId, String(thoughtId));
      assert.equal(offlineInviteAck.callType, 'video');
      assert.equal(offlineInviteAck.delivered, false);
      assert.equal(offlineInviteAck.unavailable, true);

      const unavailEvt = await unavailablePromise;
      assert.equal(unavailEvt.callId, String(call1Id));
      assert.equal(unavailEvt.reason, 'callee_offline');

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(pushRequests.length, 1);
      assert.equal(pushRequests[0][0].priority, 'high');
      assert.equal(pushRequests[0][0].data.callId, String(call1Id));
      assert.equal(pushRequests[0][0].data.conversationId, String(convId));
      assert.equal(pushRequests[0][0].data.callType, 'video');

      // End call1 so we can test live call:invite + call:signal
      await emitWithAck(clientSocket, 'call:end', { callId: String(call1Id) });

      // 2. Connect consultant, place call:invite, accept, and exchange call:signal (offer/answer/candidate/renegotiate)
      consultantSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: secret },
        reconnection: false,
      });
      await waitForSocketEvent(consultantSocket, 'connect');

      const incomingP = waitForSocketEvent(consultantSocket, 'call:incoming');
      const liveInviteAck = await emitWithAck(clientSocket, 'call:invite', {
        conversationId: String(convId),
        callType: 'video',
      });
      assert.equal(liveInviteAck.success, true);
      assert.equal(liveInviteAck.delivered, true);
      const incoming = await incomingP;
      assert.equal(incoming.callId, String(call2Id));
      assert.equal(incoming.callerId, String(clientId));
      assert.equal(incoming.calleeId, String(consultantId));
      assert.equal(incoming.conversationId, String(convId));
      assert.equal(incoming.thoughtId, String(thoughtId));

      await emitWithAck(consultantSocket, 'call:accept', { callId: String(call2Id) });

      // call:signal offer
      const sigOfferP = waitForSocketEvent(consultantSocket, 'call:signal');
      const offerAck = await emitWithAck(clientSocket, 'call:signal', {
        callId: String(call2Id),
        type: 'offer',
        sdp: { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n' },
      });
      assert.equal(offerAck.success, true);
      assert.equal(offerAck.delivered, true);
      const sigOffer = await sigOfferP;
      assert.equal(sigOffer.type, 'offer');
      assert.equal(sigOffer.callId, String(call2Id));
      assert.equal(sigOffer.callerId, String(clientId));
      assert.equal(sigOffer.calleeId, String(consultantId));
      assert.equal(sigOffer.conversationId, String(convId));
      assert.equal(sigOffer.thoughtId, String(thoughtId));
      assert.equal(sigOffer.callType, 'video');

      // call:signal answer
      const sigAnswerP = waitForSocketEvent(clientSocket, 'call:signal');
      await emitWithAck(consultantSocket, 'call:signal', {
        callId: String(call2Id),
        type: 'answer',
        sdp: { type: 'answer', sdp: 'v=0\r\na=fingerprint:sha-256 CC:DD\r\n' },
      });
      const sigAnswer = await sigAnswerP;
      assert.equal(sigAnswer.type, 'answer');
      assert.equal(sigAnswer.callId, String(call2Id));

      // call:signal candidate
      const sigCandP = waitForSocketEvent(consultantSocket, 'call:signal');
      await emitWithAck(clientSocket, 'call:signal', {
        callId: String(call2Id),
        type: 'candidate',
        candidate: { candidate: 'candidate:9 1 UDP 2122252543 10.0.0.1 12345 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      });
      const sigCand = await sigCandP;
      assert.equal(sigCand.type, 'candidate');
      assert.equal(sigCand.candidate.sdpMid, '0');

      // call:signal renegotiate
      const sigRenegP = waitForSocketEvent(consultantSocket, 'call:signal');
      await emitWithAck(clientSocket, 'call:signal', {
        callId: String(call2Id),
        type: 'renegotiate',
        sdp: { type: 'offer', sdp: 'v=0\r\nrenegotiate\r\n' },
      });
      const sigReneg = await sigRenegP;
      assert.equal(sigReneg.type, 'renegotiate');
      assert.equal(sigReneg.isRenegotiation, true);

      await emitWithAck(clientSocket, 'call:end', { callId: String(call2Id) });
    } finally {
      if (clientSocket) clientSocket.disconnect();
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('prevents premature disconnect on call:accept: idempotent _id/callId accept, dual room call:accepted, ring timeout guard, and GET /api/calls/active', async () => {
    process.env.JWT_SECRET = 'test_accept_idempotent_secret_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const callId = new mongoose.Types.ObjectId();

    const clientSid = '6'.repeat(48);
    const consultantSid = '7'.repeat(48);
    const secret = 'accept-idempotent-secret-1234567890';

    const clientToken = jwt.sign({ id: String(clientId), role: 'user', sid: clientSid }, process.env.JWT_SECRET);
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    let storedCall = null;

    stubMethod(AuthSession, 'findOne', async ({ sid }) => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: sid === clientSid ? clientId : consultantId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(secret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', (id) => {
      const resolveUser = async () => {
        if (String(id) === String(clientId)) return { _id: clientId, name: 'Client', role: 'user', avatar: '' };
        if (String(id) === String(consultantId)) {
          return { _id: consultantId, name: 'Consultant', role: 'consultant', avatar: '' };
        }
        return null;
      };
      const p = resolveUser();
      p.select = async () => resolveUser();
      return p;
    });
    stubMethod(Conversation, 'find', () => ({
      select: () => ({ lean: async () => [] }),
    }));
    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      consultant: consultantId,
    }));
    stubMethod(Conversation, 'findByIdAndUpdate', (_id, update) => ({
      populate: async () => ({
        _id: convId,
        client: clientId,
        consultant: consultantId,
        messages: [update.$push.messages],
      }),
    }));
    stubMethod(Notification, 'create', async (doc) => doc);
    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
    stubMethod(CallLog, 'updateOne', async () => ({ modifiedCount: 1 }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => (storedCall && !['ended', 'rejected', 'missed'].includes(storedCall.status) ? [storedCall] : []),
    }));
    stubMethod(CallLog, 'findOne', (query) => {
      const resolveMatch = async () => {
        if (!storedCall) return null;
        if (query?.status?.$in) {
          return query.status.$in.includes(storedCall.status) ? storedCall : null;
        }
        if (query?._id && String(query._id) === String(storedCall._id)) return storedCall;
        return null;
      };
      const p = resolveMatch();
      p.sort = () => resolveMatch();
      return p;
    });
    stubMethod(CallLog, 'findById', async (id) =>
      storedCall && String(id) === String(storedCall._id) ? storedCall : null
    );
    stubMethod(CallLog, 'create', async (payload) => {
      storedCall = wrapDoc({ _id: callId, callId: String(callId), ...payload });
      return storedCall;
    });
    stubMethod(CallLog, 'findOneAndUpdate', async (filter, update) => {
      if (
        storedCall &&
        String(storedCall._id) === String(filter._id) &&
        storedCall.status === filter.status &&
        (!filter.callee || String(storedCall.callee) === String(filter.callee))
      ) {
        Object.assign(storedCall, update.$set);
        return storedCall;
      }
      return null;
    });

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
        auth: { token: clientToken, sid: clientSid, tabSecret: secret },
        reconnection: false,
      });
      consultantSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: secret },
        reconnection: false,
      });
      await Promise.all([
        waitForSocketEvent(clientSocket, 'connect'),
        waitForSocketEvent(consultantSocket, 'connect'),
      ]);

      let endedEmitted = false;
      let acceptedCount = 0;
      clientSocket.on('call:ended', () => {
        endedEmitted = true;
      });
      consultantSocket.on('call:ended', () => {
        endedEmitted = true;
      });
      clientSocket.on('call:accepted', () => {
        acceptedCount += 1;
      });

      const incomingP = waitForSocketEvent(consultantSocket, 'call:incoming');
      await emitWithAck(clientSocket, 'call:initiate', {
        conversationId: String(convId),
        callType: 'video',
      });
      await incomingP;

      // Accept passing _id instead of callId -> both caller and callee receive call:accepted ONCE
      const callerAcceptedP = waitForSocketEvent(clientSocket, 'call:accepted');
      const calleeAcceptedP = waitForSocketEvent(consultantSocket, 'call:accepted');
      const firstAcceptAck = await emitWithAck(consultantSocket, 'call:accept', {
        _id: String(callId),
      });
      assert.equal(firstAcceptAck.success, true);
      assert.equal(firstAcceptAck.callId, String(callId));
      assert.equal(firstAcceptAck.call.status, 'accepted');
      assert.ok(firstAcceptAck.call);

      const [callerAccepted, calleeAccepted] = await Promise.all([
        callerAcceptedP,
        calleeAcceptedP,
      ]);
      assert.equal(callerAccepted.callId, String(callId));
      assert.equal(calleeAccepted.callId, String(callId));
      assert.equal(acceptedCount, 1);

      // Duplicate / idempotent accept (even when status is 'accepted', 'connecting', 'connected', or 'active')
      // must NOT emit call:accepted a second time
      for (const status of ['accepted', 'connecting', 'connected', 'active']) {
        storedCall.status = status;
        const dupAck = await emitWithAck(consultantSocket, 'call:accept', {
          callId: String(callId),
        });
        assert.equal(dupAck.success, true);
        assert.equal(dupAck.callId, String(callId));
        assert.ok(dupAck.call);

        // Offer relays cleanly in every active status
        const offerRelayedP = waitForSocketEvent(consultantSocket, 'call:offer');
        const offerAck = await emitWithAck(clientSocket, 'call:offer', {
          callId: String(callId),
          offer: { type: 'offer', sdp: `v=0\r\nstatus=${status}\r\n` },
        });
        assert.equal(offerAck.success, true);
        const relayedOffer = await offerRelayedP;
        assert.equal(relayedOffer.callId, String(callId));

        // GET /api/calls/active returns non-null activeCall for all of these statuses
        const activeRes = await requestApp('/api/calls/active', {
          headers: {
            Authorization: `Bearer ${clientToken}`,
            'X-Tab-Secret': secret,
            'X-Session-Id': clientSid,
          },
        });
        assert.equal(activeRes.status, 200);
        assert.ok(activeRes.json.data.activeCall);
        assert.equal(activeRes.json.data.activeCall.callId, String(callId));
        assert.equal(activeRes.json.data.callId, String(callId));
      }
      assert.equal(acceptedCount, 1);

      // Secondary socket disconnect must NOT trigger call:ended while primary socket stays connected
      const secondarySocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: clientToken, sid: clientSid, tabSecret: secret },
        reconnection: false,
      });
      await waitForSocketEvent(secondarySocket, 'connect');
      secondarySocket.disconnect();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(endedEmitted, false);

      // Ring timeout must NOT fire or emit call:ended once call moved past 'ringing'
      const timeoutResult = await callService.handleRingTimeout(String(callId));
      assert.equal(timeoutResult, null);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(endedEmitted, false);

      await emitWithAck(clientSocket, 'call:end', { callId: String(callId) });
    } finally {
      if (clientSocket) clientSocket.disconnect();
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('auto-cleans stale/abandoned calls older than ringTimeoutMs + 10000 so new pickup never triggers USER_BUSY', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const staleCallId = new mongoose.Types.ObjectId();
    const freshCallId = new mongoose.Types.ObjectId();

    const staleCall = wrapDoc({
      _id: staleCallId,
      caller: clientId,
      callee: consultantId,
      status: 'accepted',
      startedAt: new Date(Date.now() - 70000),
      connectedAt: null,
    });

    const calls = [staleCall];

    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: new mongoose.Types.ObjectId(),
      client: clientId,
      consultant: consultantId,
    }));
    stubMethod(User, 'findById', () => ({
      select: async () => ({ _id: consultantId, name: 'Consultant', role: 'consultant', avatar: '' }),
    }));
    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
    stubMethod(CallLog, 'updateOne', async (filter, update) => {
      const target = calls.find((c) => String(c._id) === String(filter._id));
      if (target && update?.$set) Object.assign(target, update.$set);
      return { modifiedCount: target ? 1 : 0 };
    });
    stubMethod(CallLog, 'findOne', async (query) => {
      if (query?.status?.$in) {
        return calls.find((c) => query.status.$in.includes(c.status)) || null;
      }
      return null;
    });
    stubMethod(CallLog, 'create', async (payload) => {
      const fresh = wrapDoc({ _id: freshCallId, ...payload });
      calls.push(fresh);
      return fresh;
    });

    const result = await callService.initiateCallSession({
      callerUser: { _id: clientId, name: 'Client', role: 'user', avatar: '' },
      conversationId: String(convId),
      callType: 'audio',
    });

    assert.equal(result.busy, false);
    assert.equal(String(result.call._id), String(freshCallId));
    assert.equal(staleCall.status, 'failed');
    assert.equal(staleCall.endReason, 'stale_abandoned');
  });
});
