const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { validationResult } = require('express-validator');
const { io: ioClient } = require('socket.io-client');

const app = require('../src/app');
const AuthSession = require('../src/models/AuthSession');
const User = require('../src/models/User');
const Conversation = require('../src/models/Conversation');
const Thought = require('../src/models/Thought');
const CallLog = require('../src/models/CallLog');
const Notification = require('../src/models/Notification');
const sessionManager = require('../src/utils/sessionManager');
const { getWebRTCConfig, clearIceServerCache } = require('../src/config/webrtc');
const { initiateCallRules, rejectCallRules, endCallRules } = require('../src/validators');
const callService = require('../src/services/callService');
const callController = require('../src/controllers/callController');
const { initSocketServer, closeSocketServer } = require('../src/realtime/socketServer');

const originalMethods = [];
const envSnapshot = { ...process.env };

const stubMethod = (target, key, impl) => {
  originalMethods.push({ target, key, original: target[key] });
  target[key] = impl;
};

const createMockRes = () => ({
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
});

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

const wrapDoc = (data) => {
  const doc = {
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
  };
  return doc;
};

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

afterEach(() => {
  clearIceServerCache();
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

describe('WebRTC ICE & Call Configuration', () => {
  it('returns default STUN servers when no TURN env vars are configured', async () => {
    delete process.env.TURN_URLS;
    delete process.env.ICE_SERVERS_JSON;
    delete process.env.METERED_TURN_API_KEY;

    const config = await getWebRTCConfig();
    assert.ok(Array.isArray(config.iceServers));
    assert.ok(config.iceServers.length >= 1);
    assert.equal(config.hasTurn, false);
    assert.equal(config.ringTimeoutMs, 45000);
  });

  it('includes static TURN credentials and clamps ring timeout bounds', async () => {
    process.env.TURN_URLS = 'turn:relay.example.com:3478,turns:relay.example.com:5349';
    process.env.TURN_USERNAME = 'demo-user';
    process.env.TURN_CREDENTIAL = 'demo-pass';
    process.env.CALL_RING_TIMEOUT_MS = '60000';

    const config = await getWebRTCConfig();
    assert.equal(config.hasTurn, true);
    assert.equal(config.ringTimeoutMs, 60000);
    const turnEntry = config.iceServers.find(
      (item) => Array.isArray(item.urls) && item.urls[0].startsWith('turn:')
    );
    assert.ok(turnEntry);
    assert.equal(turnEntry.username, 'demo-user');
    assert.equal(turnEntry.credential, 'demo-pass');
  });

  it('ignores malformed ICE_SERVERS_JSON safely without crashing', async () => {
    process.env.ICE_SERVERS_JSON = '{not-valid-json';
    const config = await getWebRTCConfig();
    assert.ok(config.iceServers.length >= 1);
    assert.equal(config.hasTurn, false);
  });

  it('supports TURN_URL/TURNS_URL with Coturn HMAC-SHA1 credentials and prioritizes TLS turns: relays', async () => {
    process.env.TURN_URL = 'turn:relay.example.com:3478';
    process.env.TURNS_URL = 'turns:relay.example.com:443?transport=tcp';
    process.env.TURN_SECRET = 'super_secret_coturn_key_never_exposed';

    const config = await getWebRTCConfig({ userId: '507f1f77bcf86cd799439011' });
    assert.equal(config.hasTurn, true);
    const turnEntries = config.iceServers.filter(
      (item) =>
        (typeof item.urls === 'string' && /^turns?:/i.test(item.urls)) ||
        (Array.isArray(item.urls) && item.urls.some((u) => /^turns?:/i.test(u)))
    );
    assert.equal(turnEntries.length, 2);
    assert.match(String(turnEntries[0].urls), /^turns:.*:443/);
    assert.match(String(turnEntries[1].urls), /^turn:/);
    assert.match(turnEntries[0].username, /^\d+:507f1f77bcf86cd799439011$/);
    assert.ok(turnEntries[0].credential);
    assert.equal(JSON.stringify(config.iceServers).includes('super_secret_coturn_key_never_exposed'), false);
  });

  it('fetches dynamic Metered TURN credentials via METERED_APP_NAME + METERED_API_KEY without leaking API key', async () => {
    process.env.METERED_APP_NAME = 'overthink-demo';
    process.env.METERED_API_KEY = 'secret_metered_api_key_123';

    stubMethod(global, 'fetch', async (url) => {
      assert.match(String(url), /^https:\/\/overthink-demo\.metered\.live\/api\/v1\/turn\/credentials\?apiKey=secret_metered_api_key_123/);
      return {
        ok: true,
        json: async () => [
          { urls: 'turn:a.relay.metered.ca:80', username: 'u1', credential: 'c1' },
          { urls: 'turns:a.relay.metered.ca:443?transport=tcp', username: 'u1', credential: 'c1' },
        ],
      };
    });

    const config = await getWebRTCConfig();
    assert.equal(config.hasTurn, true);
    assert.equal(JSON.stringify(config).includes('secret_metered_api_key_123'), false);
    const firstTurn = config.iceServers.find((entry) =>
      String(entry.urls).startsWith('turn')
    );
    assert.match(String(firstTurn.urls), /^turns:/);
  });
});

describe('Call Validators', () => {
  it('requires conversationId, thoughtId, or calleeId on initiateCallRules', async () => {
    const { error } = await runValidationChain(initiateCallRules, {
      body: { callType: 'video' },
    });
    assert.ok(error);
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /conversationId, thoughtId, or calleeId is required/);

    const okRes = await runValidationChain(initiateCallRules, {
      body: {
        conversationId: '507f1f77bcf86cd799439051',
        callType: 'AUDIO',
      },
    });
    assert.equal(okRes.error, null);
    assert.equal(okRes.req.body.callType, 'audio');
  });

  it('validates call id and optional reason/duration on rejectCallRules & endCallRules', async () => {
    const badReject = await runValidationChain(rejectCallRules, {
      params: { id: 'not-a-mongo-id' },
    });
    assert.ok(badReject.error);
    assert.equal(badReject.error.statusCode, 400);

    const goodEnd = await runValidationChain(endCallRules, {
      params: { id: '507f1f77bcf86cd799439051' },
      body: { durationSeconds: 42, reason: 'completed' },
    });
    assert.equal(goodEnd.error, null);
  });
});

describe('Call Service Lifecycle & Authorization', () => {
  it('resolves peer cleanly from conversation and prevents self-calls or unauthorized users', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();

    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      consultant: consultantId,
    }));

    stubMethod(User, 'findById', (id) => ({
      select: async () => {
        if (String(id) === String(consultantId)) {
          return { _id: consultantId, name: 'Dr. Roy', role: 'consultant', avatar: '' };
        }
        if (String(id) === String(clientId)) {
          return { _id: clientId, name: 'Asha', role: 'user', avatar: '' };
        }
        return null;
      },
    }));

    const clientCalling = await callService.resolveConversationAndCallee({
      callerUser: { _id: clientId, name: 'Asha', role: 'user' },
      conversationId: String(convId),
    });
    assert.equal(String(clientCalling.calleeUser._id), String(consultantId));

    const consultantCalling = await callService.resolveConversationAndCallee({
      callerUser: { _id: consultantId, name: 'Dr. Roy', role: 'consultant' },
      conversationId: String(convId),
    });
    assert.equal(String(consultantCalling.calleeUser._id), String(clientId));

    await assert.rejects(
      () =>
        callService.resolveConversationAndCallee({
          callerUser: { _id: strangerId, name: 'Stranger', role: 'user' },
          conversationId: String(convId),
        }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        callService.resolveConversationAndCallee({
          callerUser: { _id: clientId, name: 'Asha', role: 'user' },
          calleeId: String(clientId),
        }),
      (err) => err.statusCode === 400 && err.data?.code === 'SELF_CALL_NOT_ALLOWED'
    );
  });

  it('transitions call ringing -> active -> ended and records conversation call bubble', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const callId = new mongoose.Types.ObjectId();

    let storedCall = null;
    let pushedChatMessage = null;

    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      consultant: consultantId,
    }));
    stubMethod(User, 'findById', () => ({
      select: async () => ({ _id: consultantId, name: 'Dr. Roy', role: 'consultant', avatar: '' }),
    }));
    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
    stubMethod(CallLog, 'findOne', async (query) => {
      if (query?.status?.$in) return null;
      return storedCall;
    });
    stubMethod(CallLog, 'create', async (payload) => {
      storedCall = wrapDoc({ _id: callId, ...payload });
      return storedCall;
    });
    stubMethod(CallLog, 'findOneAndUpdate', async (filter, update) => {
      if (storedCall && String(storedCall._id) === String(filter._id) && storedCall.status === filter.status) {
        Object.assign(storedCall, update.$set);
        return storedCall;
      }
      return null;
    });
    stubMethod(Conversation, 'findByIdAndUpdate', (_id, update) => ({
      populate: async () => {
        pushedChatMessage = update.$push.messages;
        return {
          _id: convId,
          client: clientId,
          consultant: consultantId,
          messages: [pushedChatMessage],
        };
      },
    }));

    const initResult = await callService.initiateCallSession({
      callerUser: { _id: clientId, name: 'Asha', role: 'user', avatar: '' },
      conversationId: String(convId),
      callType: 'video',
    });
    assert.equal(initResult.busy, false);
    assert.equal(initResult.call.status, 'ringing');

    const acceptResult = await callService.acceptCallSession({
      callId: String(callId),
      user: { _id: consultantId, name: 'Dr. Roy', role: 'consultant', avatar: '' },
    });
    assert.equal(acceptResult.call.status, 'accepted');
    assert.ok(acceptResult.call.acceptedAt);

    // Simulate 15 seconds elapsed since acceptance
    storedCall.acceptedAt = new Date(Date.now() - 15000);

    const endResult = await callService.endCallSession({
      callId: String(callId),
      user: { _id: clientId, name: 'Asha', role: 'user', avatar: '' },
    });
    assert.equal(endResult.call.status, 'ended');
    assert.ok(endResult.call.durationSeconds >= 14);
    assert.ok(pushedChatMessage);
    assert.equal(pushedChatMessage.messageType, 'call');
    assert.equal(pushedChatMessage.callEvent.status, 'ended');
    assert.match(pushedChatMessage.text, /Video call/);
  });

  it('marks unanswered call as missed on ring timeout and notifies callee', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const callId = new mongoose.Types.ObjectId();

    const ringingCall = wrapDoc({
      _id: callId,
      caller: clientId,
      callee: consultantId,
      conversation: convId,
      callerName: 'Asha',
      callType: 'audio',
      status: 'ringing',
      durationSeconds: 0,
    });

    let createdNotif = null;
    let pushedChatMessage = null;

    stubMethod(CallLog, 'findOneAndUpdate', async (_filter, update) => {
      Object.assign(ringingCall, update.$set);
      return ringingCall;
    });
    stubMethod(Conversation, 'findByIdAndUpdate', (_id, update) => ({
      populate: async () => {
        pushedChatMessage = update.$push.messages;
        return {
          _id: convId,
          client: clientId,
          consultant: consultantId,
          messages: [pushedChatMessage],
        };
      },
    }));
    stubMethod(Notification, 'create', async (doc) => {
      createdNotif = doc;
      return doc;
    });

    const missed = await callService.handleRingTimeout(String(callId));
    assert.equal(missed.status, 'missed');
    assert.equal(missed.endReason, 'missed_timeout');
    assert.equal(pushedChatMessage.text, 'Missed audio call');
    assert.equal(pushedChatMessage.isRead, false);
    assert.equal(createdNotif.type, 'missed_call');
    assert.equal(String(createdNotif.recipient), String(consultantId));
  });

  it('returns 409 CALLEE_BUSY via controller when recipient is already in another call', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();

    stubMethod(Conversation, 'findById', async () => ({
      _id: convId,
      thought: new mongoose.Types.ObjectId(),
      client: clientId,
      consultant: consultantId,
    }));
    stubMethod(User, 'findById', () => ({
      select: async () => ({ _id: consultantId, name: 'Dr. Roy', role: 'consultant', avatar: '' }),
    }));
    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
    stubMethod(CallLog, 'findOne', async (query) => {
      if (query?.$or?.some((part) => String(part.caller) === String(consultantId))) {
        return { _id: new mongoose.Types.ObjectId(), status: 'active' };
      }
      return null;
    });
    stubMethod(CallLog, 'create', async (payload) => wrapDoc({ _id: new mongoose.Types.ObjectId(), ...payload }));
    stubMethod(Conversation, 'findByIdAndUpdate', () => ({
      populate: async () => null,
    }));
    stubMethod(Notification, 'create', async (doc) => doc);

    const res = createMockRes();
    let nextErr = null;
    await callController.initiateCall(
      {
        user: { _id: clientId, name: 'Asha', role: 'user', avatar: '' },
        body: { conversationId: String(convId), callType: 'audio' },
      },
      res,
      (err) => {
        nextErr = err;
      }
    );

    assert.ok(nextErr);
    assert.equal(nextErr.statusCode, 409);
    assert.equal(nextErr.data.code, 'CALLEE_BUSY');
  });
});

describe('Real-Time Socket.IO Audio/Video Call Signaling (End-to-End)', () => {
  it('authenticates sessions and relays full WhatsApp-style video call flow', async () => {
    process.env.JWT_SECRET = 'test_socket_secret_key_for_webrtc_signaling_123456';

    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const callId = new mongoose.Types.ObjectId();

    const clientSid = '1'.repeat(48);
    const consultantSid = '2'.repeat(48);
    const clientSecret = 'client-tab-secret-1234567890';
    const consultantSecret = 'consultant-tab-secret-1234567890';

    const clientToken = jwt.sign({ id: String(clientId), role: 'user', sid: clientSid }, process.env.JWT_SECRET);
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    const clientUser = { _id: clientId, name: 'Client Asha', role: 'user', avatar: '' };
    const consultantUser = { _id: consultantId, name: 'Consultant Roy', role: 'consultant', avatar: '' };

    let storedCall = null;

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
        if (String(id) === String(clientId)) return clientUser;
        if (String(id) === String(consultantId)) return consultantUser;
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

    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => (storedCall && ['ringing', 'active'].includes(storedCall.status) ? [storedCall] : []),
    }));
    stubMethod(CallLog, 'findOne', async (query) => {
      if (query?.status?.$in) return null;
      if (storedCall && String(query?._id) === String(storedCall._id)) return storedCall;
      return null;
    });
    stubMethod(CallLog, 'findById', async (id) =>
      storedCall && String(id) === String(storedCall._id) ? storedCall : null
    );
    stubMethod(CallLog, 'create', async (payload) => {
      storedCall = wrapDoc({ _id: callId, ...payload });
      return storedCall;
    });
    stubMethod(CallLog, 'findOneAndUpdate', async (filter, update) => {
      if (storedCall && String(storedCall._id) === String(filter._id) && storedCall.status === filter.status) {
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
    let unauthSocket;

    try {
      // 1. Unauthenticated connection must be rejected
      unauthSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        reconnection: false,
      });
      const connectErr = await new Promise((resolve) => {
        unauthSocket.once('connect_error', resolve);
      });
      assert.match(connectErr.message, /Authentication required/);

      // 2. Connect Client & Consultant
      clientSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: clientToken, sid: clientSid, tabSecret: clientSecret },
        reconnection: false,
      });
      consultantSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: consultantSecret },
        reconnection: false,
      });

      await Promise.all([
        waitForSocketEvent(clientSocket, 'connect'),
        waitForSocketEvent(consultantSocket, 'connect'),
      ]);

      // 3. Client initiates video call -> Consultant receives call:incoming, Client receives call:ringing
      const incomingPromise = waitForSocketEvent(consultantSocket, 'call:incoming');
      const ringingPromise = waitForSocketEvent(clientSocket, 'call:ringing');

      const initAck = await emitWithAck(clientSocket, 'call:initiate', {
        conversationId: String(convId),
        callerId: String(consultantId), // Spoof attempt must be ignored in favor of verified JWT user
        callType: 'video',
      });
      assert.equal(initAck.success, true);
      assert.equal(initAck.callId, String(callId));
      assert.equal(initAck.busy, false);
      assert.equal(initAck.data.calleeOnline, true);

      const [incomingPayload, ringingPayload] = await Promise.all([incomingPromise, ringingPromise]);
      assert.equal(incomingPayload.callId, String(callId));
      assert.equal(incomingPayload.callType, 'video');
      assert.equal(incomingPayload.caller.name, 'Client Asha');
      assert.equal(String(incomingPayload.caller._id), String(clientId));
      assert.equal(ringingPayload.callId, String(callId));

      // 4. Consultant accepts call -> Client receives call:accepted
      const acceptedPromise = waitForSocketEvent(clientSocket, 'call:accepted');
      const acceptAck = await emitWithAck(consultantSocket, 'call:accept', {
        callId: String(callId),
      });
      assert.equal(acceptAck.success, true);
      const acceptedPayload = await acceptedPromise;
      assert.equal(acceptedPayload.callId, String(callId));

      // 5. WebRTC SDP Offer / Answer / ICE Candidate (verbatim DTLS a=fingerprint:) & Upgrade / Media Relay
      const offerSdpText =
        'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99\r\n';
      const offerPromise = waitForSocketEvent(consultantSocket, 'call:offer');
      const offerAck = await emitWithAck(clientSocket, 'call:offer', {
        callId: String(callId),
        sdp: { type: 'offer', sdp: offerSdpText },
      });
      assert.equal(offerAck.success, true);
      const relayedOffer = await offerPromise;
      assert.equal(relayedOffer.sdp.type, 'offer');
      assert.equal(relayedOffer.sdp.sdp, offerSdpText);

      const answerSdpText =
        'v=0\r\no=- 456 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF\r\n';
      const answerPromise = waitForSocketEvent(clientSocket, 'call:answer');
      const answerAck = await emitWithAck(consultantSocket, 'call:answer', {
        callId: String(callId),
        sdp: { type: 'answer', sdp: answerSdpText },
      });
      assert.equal(answerAck.success, true);
      const relayedAnswer = await answerPromise;
      assert.equal(relayedAnswer.sdp.type, 'answer');
      assert.equal(relayedAnswer.sdp.sdp, answerSdpText);

      const icePromise = waitForSocketEvent(consultantSocket, 'call:ice-candidate');
      await emitWithAck(clientSocket, 'call:ice-candidate', {
        callId: String(callId),
        candidate: { candidate: 'candidate:1 1 UDP 2122252543 192.168.1.2 54321 typ host' },
      });
      const relayedIce = await icePromise;
      assert.match(relayedIce.candidate.candidate, /^candidate:1/);

      const endOfCandidatesPromise = waitForSocketEvent(consultantSocket, 'call:ice-candidate');
      const endOfCandidatesAck = await emitWithAck(clientSocket, 'call:ice-candidate', {
        callId: String(callId),
        candidate: null,
      });
      assert.equal(endOfCandidatesAck.success, true);
      const relayedEndOfCandidates = await endOfCandidatesPromise;
      assert.equal(relayedEndOfCandidates.candidate, null);

      const upgradeReqPromise = waitForSocketEvent(consultantSocket, 'call:upgrade-request');
      await emitWithAck(clientSocket, 'call:upgrade-request', {
        callId: String(callId),
        toCallType: 'video',
      });
      const relayedUpgradeReq = await upgradeReqPromise;
      assert.equal(relayedUpgradeReq.toCallType, 'video');
      assert.equal(relayedUpgradeReq.targetType, 'video');

      const upgradeResPromise = waitForSocketEvent(clientSocket, 'call:upgrade-response');
      await emitWithAck(consultantSocket, 'call:upgrade-response', {
        callId: String(callId),
        accepted: true,
        toCallType: 'video',
      });
      const relayedUpgradeRes = await upgradeResPromise;
      assert.equal(relayedUpgradeRes.accepted, true);
      assert.equal(relayedUpgradeRes.toCallType, 'video');

      const mediaPromise = waitForSocketEvent(consultantSocket, 'call:media-state');
      await emitWithAck(clientSocket, 'call:media-state', {
        callId: String(callId),
        audioEnabled: false,
        videoEnabled: true,
      });
      const relayedMedia = await mediaPromise;
      assert.equal(relayedMedia.audioEnabled, false);
      assert.equal(relayedMedia.videoEnabled, true);

      // 6. Client ends call -> Consultant receives call:ended
      const endedPromise = waitForSocketEvent(consultantSocket, 'call:ended');
      const endAck = await emitWithAck(clientSocket, 'call:end', {
        callId: String(callId),
        durationSeconds: 30,
      });
      assert.equal(endAck.success, true);
      const endedPayload = await endedPromise;
      assert.equal(endedPayload.status, 'ended');
      assert.equal(endedPayload.durationSeconds, 30);
    } finally {
      if (unauthSocket) unauthSocket.disconnect();
      if (clientSocket) clientSocket.disconnect();
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces multi-device call:answered-elsewhere, unauthorized participant block, and normalized REST fields', async () => {
    process.env.JWT_SECRET = 'test_multidevice_call_secret_1234567890';
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const callId = new mongoose.Types.ObjectId();

    const consultantSid1 = 'a'.repeat(48);
    const consultantSid2 = 'b'.repeat(48);
    const strangerSid = 'c'.repeat(48);
    const secret = 'multi-device-secret-1234567890';

    const token1 = jwt.sign({ id: String(consultantId), role: 'consultant', sid: consultantSid1 }, process.env.JWT_SECRET);
    const token2 = jwt.sign({ id: String(consultantId), role: 'consultant', sid: consultantSid2 }, process.env.JWT_SECRET);
    const strangerToken = jwt.sign({ id: String(strangerId), role: 'user', sid: strangerSid }, process.env.JWT_SECRET);

    const activeCallDoc = wrapDoc({
      _id: callId,
      caller: clientId,
      callee: consultantId,
      participants: [clientId, consultantId],
      conversation: convId,
      callType: 'audio',
      status: 'ringing',
      startedAt: new Date(),
      acceptedAt: null,
      durationSeconds: 0,
    });

    stubMethod(AuthSession, 'findOne', async ({ sid }) => ({
      _id: new mongoose.Types.ObjectId(),
      sid,
      user: sid === strangerSid ? strangerId : consultantId,
      tabBound: true,
      tabSecretHash: sessionManager.hashTabSecret(secret),
      isActive: true,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      lastActivityAt: new Date(),
    }));
    stubMethod(User, 'findById', (id) => {
      const resolveUser = async () =>
        String(id) === String(strangerId)
          ? { _id: strangerId, name: 'Stranger', role: 'user', avatar: '' }
          : { _id: consultantId, name: 'Dr. Roy', role: 'consultant', avatar: '' };
      const p = resolveUser();
      p.select = async () => resolveUser();
      return p;
    });
    stubMethod(Conversation, 'find', () => ({
      select: () => ({ lean: async () => [] }),
    }));
    stubMethod(CallLog, 'find', () => ({ sort: async () => [] }));
    stubMethod(CallLog, 'findOne', async () => null);
    stubMethod(CallLog, 'findById', async () => activeCallDoc);
    stubMethod(CallLog, 'findOneAndUpdate', async (_filter, update) => {
      Object.assign(activeCallDoc, update.$set);
      return activeCallDoc;
    });

    const server = http.createServer(app);
    const io = initSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    let socket1;
    let socket2;
    let strangerSocket;
    try {
      socket1 = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: token1, sid: consultantSid1, tabSecret: secret },
        reconnection: false,
      });
      socket2 = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: token2, sid: consultantSid2, tabSecret: secret },
        reconnection: false,
      });
      strangerSocket = ioClient(baseUrl, {
        transports: ['websocket'],
        auth: { token: strangerToken, sid: strangerSid, tabSecret: secret },
        reconnection: false,
      });

      await Promise.all([
        waitForSocketEvent(socket1, 'connect'),
        waitForSocketEvent(socket2, 'connect'),
        waitForSocketEvent(strangerSocket, 'connect'),
      ]);

      // Stranger cannot relay SDP offer for someone else's callId
      const strangerOfferAck = await emitWithAck(strangerSocket, 'call:offer', {
        callId: String(callId),
        sdp: { type: 'offer', sdp: 'v=0\r\n' },
      });
      assert.equal(strangerOfferAck.success, false);
      assert.equal(strangerOfferAck.statusCode, 403);

      // Accepting on device 1 notifies device 2 with call:answered-elsewhere
      const elsewherePromise = waitForSocketEvent(socket2, 'call:answered-elsewhere');
      const acceptAck = await emitWithAck(socket1, 'call:accept', { callId: String(callId) });
      assert.equal(acceptAck.success, true);
      const elsewherePayload = await elsewherePromise;
      assert.equal(elsewherePayload.callId, String(callId));

      // REST controller acceptCall returns normalized callId, caller, callee, callType, status, startedAt, acceptedAt, ringTimeoutMs
      const restRes = createMockRes();
      await callController.acceptCall(
        { params: { id: String(callId) }, user: { _id: consultantId, role: 'consultant' } },
        restRes,
        (err) => {
          throw err;
        }
      );
      assert.equal(restRes.statusCode, 200);
      assert.equal(restRes.body.data.callId, String(callId));
      assert.equal(String(restRes.body.data.caller), String(clientId));
      assert.equal(String(restRes.body.data.callee), String(consultantId));
      assert.equal(restRes.body.data.callType, 'audio');
      assert.equal(restRes.body.data.status, 'accepted');
      assert.ok(restRes.body.data.startedAt);
      assert.ok(restRes.body.data.acceptedAt);
      assert.equal(restRes.body.data.ringTimeoutMs, 45000);
    } finally {
      if (socket1) socket1.disconnect();
      if (socket2) socket2.disconnect();
      if (strangerSocket) strangerSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('requires valid TURN credentials for hasTurn=true and caches METERED_DOMAIN lookups', async () => {
    process.env.TURN_URL = 'turn:relay.example.com:3478';
    delete process.env.TURN_USERNAME;
    delete process.env.TURN_CREDENTIAL;
    delete process.env.TURN_SECRET;
    delete process.env.COTURN_SECRET;

    const missingCredsConfig = await getWebRTCConfig();
    assert.equal(missingCredsConfig.hasTurn, false);

    delete process.env.TURN_URL;
    process.env.METERED_DOMAIN = 'overthink-prod.metered.live';
    process.env.METERED_API_KEY = 'metered_secret_987654';

    let fetchCount = 0;
    stubMethod(global, 'fetch', async (url) => {
      fetchCount += 1;
      assert.match(
        String(url),
        /^https:\/\/overthink-prod\.metered\.live\/api\/v1\/turn\/credentials\?apiKey=metered_secret_987654$/
      );
      return {
        ok: true,
        json: async () => [
          { urls: 'stun:stun.relay.metered.ca:80' },
          { urls: 'turn:global.relay.metered.ca:80?transport=tcp', username: 'u', credential: 'p' },
          { urls: 'turns:global.relay.metered.ca:443?transport=tcp', username: 'u', credential: 'p' },
        ],
      };
    });

    const first = await getWebRTCConfig();
    const second = await getWebRTCConfig();
    assert.equal(fetchCount, 1);
    assert.equal(first.hasTurn, true);
    assert.equal(second.hasTurn, true);
    assert.equal(first.ringTimeoutMs, 45000);
    assert.equal(JSON.stringify(first).includes('metered_secret_987654'), false);
  });

  it('supports Cloudflare dynamic TURN credentials without leaking API token', async () => {
    process.env.CLOUDFLARE_TURN_TOKEN_ID = 'cf-turn-token-id';
    process.env.CLOUDFLARE_TURN_API_TOKEN = 'cf_secret_api_token_xyz';

    stubMethod(global, 'fetch', async (url, opts) => {
      assert.match(
        String(url),
        /^https:\/\/rtc\.live\.cloudflare\.com\/v1\/turn\/keys\/cf-turn-token-id\/credentials\/generate-ice-servers$/
      );
      assert.equal(opts.headers.Authorization, 'Bearer cf_secret_api_token_xyz');
      return {
        ok: true,
        json: async () => ({
          iceServers: {
            urls: [
              'stun:stun.cloudflare.com:3478',
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:3478?transport=tcp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
            ],
            username: 'cf-user',
            credential: 'cf-pass',
          },
        }),
      };
    });

    const config = await getWebRTCConfig();
    assert.equal(config.hasTurn, true);
    assert.equal(JSON.stringify(config).includes('cf_secret_api_token_xyz'), false);
    const turnEntry = config.iceServers.find((entry) =>
      Array.isArray(entry.urls) && entry.urls.some((u) => u.startsWith('turns:'))
    );
    assert.ok(turnEntry);
    assert.equal(turnEntry.username, 'cf-user');
  });

  it('handles busy guard, room-independent signaling, page_unload cleanup, and REST fallback consistency', async () => {
    process.env.JWT_SECRET = 'test_comprehensive_call_contract_1234567890';
    stubMethod(mongoose.connection, 'readyState', 1);

    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const call1Id = new mongoose.Types.ObjectId();
    const call2Id = new mongoose.Types.ObjectId();

    const clientSid = 'd'.repeat(48);
    const consultantSid = 'e'.repeat(48);
    const secret = 'contract-test-secret-1234567890';

    const clientToken = jwt.sign({ id: String(clientId), role: 'user', sid: clientSid }, process.env.JWT_SECRET);
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    const calls = [];
    let nextCallCounter = 0;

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
        if (String(id) === String(clientId)) return { _id: clientId, name: 'Client A', role: 'user', avatar: '' };
        if (String(id) === String(consultantId)) {
          return { _id: consultantId, name: 'Consultant B', role: 'consultant', avatar: '' };
        }
        return null;
      };
      const p = resolveUser();
      p.select = async () => resolveUser();
      return p;
    });
    // Explicitly NO conversation rooms joined on connect
    stubMethod(Conversation, 'find', () => ({
      select: () => ({ lean: async () => [] }),
    }));
    stubMethod(CallLog, 'updateMany', async () => ({ modifiedCount: 0 }));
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
        if (query?._id) {
          return calls.find((c) => String(c._id) === String(query._id)) || null;
        }
        return null;
      };
      const promise = resolveMatch();
      promise.sort = () => resolveMatch();
      return promise;
    });
    stubMethod(CallLog, 'findById', async (id) => calls.find((c) => String(c._id) === String(id)) || null);
    stubMethod(CallLog, 'create', async (payload) => {
      nextCallCounter += 1;
      const doc = wrapDoc({
        _id: nextCallCounter === 1 ? call1Id : call2Id,
        ...payload,
        callId: String(nextCallCounter === 1 ? call1Id : call2Id),
      });
      calls.push(doc);
      return doc;
    });
    stubMethod(CallLog, 'findOneAndUpdate', async (filter, update) => {
      const match = calls.find(
        (c) =>
          String(c._id) === String(filter._id) &&
          c.status === filter.status &&
          (!filter.callee || String(c.callee) === String(filter.callee))
      );
      if (!match) return null;
      Object.assign(match, update.$set);
      return match;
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

      // 1. Initiate by calleeId (no conversationId/room required)
      const incomingP = waitForSocketEvent(consultantSocket, 'call:incoming');
      const initAck = await emitWithAck(clientSocket, 'call:initiate', {
        calleeId: String(consultantId),
        callType: 'video',
      });
      assert.equal(initAck.success, true);
      assert.equal(initAck.callId, String(call1Id));
      assert.equal(initAck.ringTimeoutMs, 45000);
      const incoming = await incomingP;
      assert.equal(incoming.callId, String(call1Id));

      // 2. call:ring-ack -> call:ringing to caller
      const ringAckNotifyP = waitForSocketEvent(clientSocket, 'call:ringing');
      const ringAckRes = await emitWithAck(consultantSocket, 'call:ring-ack', {
        callId: String(call1Id),
      });
      assert.equal(ringAckRes.success, true);
      const ringNotify = await ringAckNotifyP;
      assert.equal(ringNotify.callId, String(call1Id));

      // 3. Busy guard while call1 is ringing -> acks USER_BUSY
      const busyEventP = waitForSocketEvent(clientSocket, 'call:busy');
      const busyAck = await emitWithAck(clientSocket, 'call:initiate', {
        calleeId: String(consultantId),
        callType: 'audio',
      });
      assert.equal(busyAck.success, false);
      assert.equal(busyAck.busy, true);
      assert.equal(busyAck.code, 'USER_BUSY');
      await busyEventP;

      // 4. Accept returns callId in ack
      const acceptedP = waitForSocketEvent(clientSocket, 'call:accepted');
      const acceptAck = await emitWithAck(consultantSocket, 'call:accept', { callId: String(call1Id) });
      assert.equal(acceptAck.success, true);
      assert.equal(acceptAck.callId, String(call1Id));
      assert.ok(acceptAck.call);
      const acceptedEvt = await acceptedP;
      assert.equal(acceptedEvt.callId, String(call1Id));

      // 5. ICE candidate with sdpMid/sdpMLineIndex relayed verbatim ONLY to peer, not sender
      let senderReceivedIce = false;
      clientSocket.once('call:ice-candidate', () => {
        senderReceivedIce = true;
      });
      const peerIceP = waitForSocketEvent(consultantSocket, 'call:ice-candidate');
      const candidateObj = {
        candidate: 'candidate:42 1 UDP 2122252543 10.0.0.5 40000 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      };
      await emitWithAck(clientSocket, 'call:ice-candidate', {
        callId: String(call1Id),
        candidate: candidateObj,
      });
      const relayedIce = await peerIceP;
      assert.equal(relayedIce.callId, String(call1Id));
      assert.deepEqual(relayedIce.candidate, candidateObj);
      assert.equal(senderReceivedIce, false);

      // 6. GET /api/calls/active returns normalized active call
      const activeRes = createMockRes();
      await callController.getActiveCall({ user: { _id: clientId } }, activeRes, (e) => {
        throw e;
      });
      assert.equal(activeRes.statusCode, 200);
      assert.equal(activeRes.body.data.callId, String(call1Id));
      assert.equal(activeRes.body.data.status, 'accepted');
      assert.equal(activeRes.body.data.activeCall.callId, String(call1Id));

      // 7. call:end with reason: 'page_unload' emits call:ended with callId, reason, durationSeconds and clears busy lock
      const peerEndedP = waitForSocketEvent(consultantSocket, 'call:ended');
      const endAck = await emitWithAck(clientSocket, 'call:end', {
        callId: String(call1Id),
        reason: 'page_unload',
        durationSeconds: 18,
      });
      assert.equal(endAck.success, true);
      assert.equal(endAck.callId, String(call1Id));
      const endedEvt = await peerEndedP;
      assert.equal(endedEvt.callId, String(call1Id));
      assert.equal(endedEvt.reason, 'page_unload');
      assert.equal(endedEvt.durationSeconds, 18);

      // 8. Second call via REST POST /api/calls/initiate succeeds because busy lock cleared, and REST reject emits call:rejected + call:ended with callId
      const restInitRes = createMockRes();
      const incoming2P = waitForSocketEvent(consultantSocket, 'call:incoming');
      await callController.initiateCall(
        {
          user: { _id: clientId, name: 'Client A', role: 'user', avatar: '' },
          body: { calleeId: String(consultantId), callType: 'audio' },
        },
        restInitRes,
        (e) => {
          throw e;
        }
      );
      assert.equal(restInitRes.statusCode, 201);
      assert.equal(restInitRes.body.data.callId, String(call2Id));
      assert.equal(restInitRes.body.data.status, 'ringing');
      await incoming2P;

      const rejectedP = waitForSocketEvent(clientSocket, 'call:rejected');
      const ended2P = waitForSocketEvent(clientSocket, 'call:ended');
      const restRejectRes = createMockRes();
      await callController.rejectCall(
        {
          params: { id: String(call2Id) },
          user: { _id: consultantId, name: 'Consultant B', role: 'consultant', avatar: '' },
          body: { reason: 'busy_now' },
        },
        restRejectRes,
        (e) => {
          throw e;
        }
      );
      assert.equal(restRejectRes.statusCode, 200);
      assert.equal(restRejectRes.body.data.callId, String(call2Id));
      assert.equal(restRejectRes.body.data.status, 'rejected');
      const [rejectedEvt, ended2Evt] = await Promise.all([rejectedP, ended2P]);
      assert.equal(rejectedEvt.callId, String(call2Id));
      assert.equal(ended2Evt.callId, String(call2Id));
      assert.equal(ended2Evt.reason, 'busy_now');
    } finally {
      if (clientSocket) clientSocket.disconnect();
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
