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
const Notification = require('../src/models/Notification');
const Thought = require('../src/models/Thought');
const User = require('../src/models/User');
const conversationController = require('../src/controllers/conversationController');
const thoughtController = require('../src/controllers/thoughtController');
const authController = require('../src/controllers/authController');
const sessionManager = require('../src/utils/sessionManager');
const callService = require('../src/services/callService');
const { initSocketServer, closeSocketServer } = require('../src/realtime/socketServer');
const {
  sendMessageRules,
  reactMessageRules,
  resetPasswordRules,
  sendPasswordResetOtpRules,
} = require('../src/validators');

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

describe('Conversation Message Schema & WhatsApp Chat Features', () => {
  it('initializes new message fields with defaults and serializes reactions Map to plain object', () => {
    const conv = new Conversation({
      thought: new mongoose.Types.ObjectId(),
      client: new mongoose.Types.ObjectId(),
      clientName: 'Asha',
      consultant: new mongoose.Types.ObjectId(),
      consultantName: 'Dr. Roy',
      messages: [
        {
          senderName: 'Asha',
          text: 'Hello doctor',
        },
        {
          senderName: 'Dr. Roy',
          text: 'Forwarded insight',
          replyTo: {
            id: 'msg-1',
            senderId: 'user-1',
            senderName: 'Asha',
            text: 'Hello doctor',
            hasAttachments: false,
          },
          forwardedFrom: 'Initial Consultation',
          starredBy: ['user-1'],
          reactions: { '❤️': ['user-1'] },
          hiddenFor: ['user-2'],
        },
      ],
    });

    const json = conv.toJSON();
    assert.equal(json.messages[0].replyTo, null);
    assert.equal(json.messages[0].forwardedFrom, null);
    assert.deepEqual(json.messages[0].starredBy, []);
    assert.deepEqual(json.messages[0].reactions, {});
    assert.deepEqual(json.messages[0].hiddenFor, []);

    assert.equal(json.messages[1].replyTo.id, 'msg-1');
    assert.equal(json.messages[1].replyTo.senderName, 'Asha');
    assert.equal(json.messages[1].forwardedFrom, 'Initial Consultation');
    assert.deepEqual(json.messages[1].starredBy, ['user-1']);
    assert.deepEqual(json.messages[1].reactions, { '❤️': ['user-1'] });
    assert.deepEqual(json.messages[1].hiddenFor, ['user-2']);
  });

  it('filters hiddenFor messages, maps per-user isStarred, and serializes reactions on GET conversations', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();

    const convDoc = new Conversation({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      clientName: 'Asha',
      consultant: consultantId,
      consultantName: 'Dr. Roy',
      messages: [
        {
          _id: new mongoose.Types.ObjectId(),
          sender: clientId,
          senderName: 'Asha',
          text: 'Visible and starred by client',
          starredBy: [String(clientId)],
          reactions: { '❤️': [String(consultantId)] },
          hiddenFor: [],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          sender: consultantId,
          senderName: 'Dr. Roy',
          text: 'Hidden for client only',
          starredBy: [String(consultantId)],
          reactions: {},
          hiddenFor: [String(clientId)],
        },
      ],
    });

    stubMethod(Conversation, 'find', () => ({
      sort: () => ({
        populate: async () => [convDoc],
      }),
    }));

    const clientRes = createMockRes();
    await conversationController.getConversations(
      { user: { _id: clientId, id: String(clientId), role: 'user' } },
      clientRes,
      (err) => {
        throw err;
      }
    );

    assert.equal(clientRes.statusCode, 200);
    const clientMessages = clientRes.body.data.conversations[0].messages;
    assert.equal(clientMessages.length, 1);
    assert.equal(clientMessages[0].text, 'Visible and starred by client');
    assert.equal(clientMessages[0].isStarred, true);
    assert.deepEqual(clientMessages[0].reactions, { '❤️': [String(consultantId)] });

    const consultantRes = createMockRes();
    await conversationController.getConversations(
      { user: { _id: consultantId, id: String(consultantId), role: 'consultant' } },
      consultantRes,
      (err) => {
        throw err;
      }
    );

    const consultantMessages = consultantRes.body.data.conversations[0].messages;
    assert.equal(consultantMessages.length, 2);
    assert.equal(consultantMessages[0].isStarred, false);
    assert.equal(consultantMessages[1].isStarred, true);
  });

  it('supports single conversation fetch with participant check and per-user message mapping', async () => {
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();

    const convDoc = new Conversation({
      _id: convId,
      thought: new mongoose.Types.ObjectId(),
      client: clientId,
      clientName: 'Asha',
      consultant: consultantId,
      consultantName: 'Dr. Roy',
      messages: [
        {
          _id: new mongoose.Types.ObjectId(),
          sender: clientId,
          senderName: 'Asha',
          text: 'Message 1',
          starredBy: [String(clientId)],
          reactions: { '👍': [String(clientId)] },
          hiddenFor: [],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          sender: consultantId,
          senderName: 'Dr. Roy',
          text: 'Message 2 hidden',
          hiddenFor: [String(clientId)],
        },
      ],
    });

    stubMethod(Conversation, 'findById', () => ({
      populate: async () => convDoc,
    }));

    const strangerErr = await new Promise((resolve) => {
      conversationController.getConversationById(
        { params: { id: String(convId) }, user: { _id: strangerId, role: 'user' } },
        createMockRes(),
        resolve
      );
    });
    assert.equal(strangerErr.statusCode, 403);

    const okRes = createMockRes();
    await conversationController.getConversationById(
      { params: { id: String(convId) }, user: { _id: clientId, id: String(clientId), role: 'user' } },
      okRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.data.conversation.messages.length, 1);
    assert.equal(okRes.body.data.conversation.messages[0].isStarred, true);
    assert.deepEqual(okRes.body.data.conversation.messages[0].reactions, {
      '👍': [String(clientId)],
    });
  });

  it('saves replyTo and forwardedFrom in sendMessage and emits them in Socket.IO message:new', async () => {
    process.env.JWT_SECRET = 'test_chat_socket_secret_key_1234567890';
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const consultantSid = '3'.repeat(48);
    const consultantSecret = 'consultant-secret-1234567890';
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    const convDoc = new Conversation({
      _id: convId,
      thought: thoughtId,
      client: clientId,
      clientName: 'Asha',
      consultant: consultantId,
      consultantName: 'Dr. Roy',
      messages: [],
    });

    stubMethod(AuthSession, 'findOne', async ({ sid }) => {
      if (sid !== consultantSid) return null;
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
    });
    stubMethod(User, 'findById', () => ({
      _id: consultantId,
      name: 'Dr. Roy',
      role: 'consultant',
      avatar: '',
    }));
    stubMethod(Conversation, 'find', () => ({
      select: () => ({
        lean: async () => [{ _id: convId, client: clientId, consultant: consultantId }],
      }),
    }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => [],
    }));
    stubMethod(CallLog, 'findOne', async () => null);
    stubMethod(Conversation, 'findById', async () => convDoc);
    stubMethod(Conversation, 'findByIdAndUpdate', (_id, update) => ({
      populate: async () => {
        convDoc.messages.push(update.$push.messages);
        return convDoc;
      },
    }));
    stubMethod(Notification, 'create', async (doc) => doc);

    const server = http.createServer(app);
    const io = initSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    let consultantSocket;
    try {
      consultantSocket = ioClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: consultantSecret },
        reconnection: false,
      });
      await waitForSocketEvent(consultantSocket, 'connect');

      const messageNewPromise = waitForSocketEvent(consultantSocket, 'message:new');
      const res = createMockRes();
      await conversationController.sendMessage(
        {
          params: { conversationId: String(convId) },
          user: { _id: clientId, id: String(clientId), name: 'Asha', role: 'user', avatar: '' },
          body: {
            text: 'Replying and forwarding',
            replyTo: {
              id: 'orig-1',
              senderId: String(consultantId),
              senderName: 'Dr. Roy',
              text: 'Earlier advice',
              hasAttachments: true,
            },
            forwardedFrom: 'Previous Thread',
          },
        },
        res,
        (err) => {
          throw err;
        }
      );

      assert.equal(res.statusCode, 201);
      assert.equal(res.body.data.message.replyTo.id, 'orig-1');
      assert.equal(res.body.data.message.replyTo.hasAttachments, true);
      assert.equal(res.body.data.message.forwardedFrom, 'Previous Thread');

      const socketPayload = await messageNewPromise;
      assert.equal(socketPayload.conversationId, String(convId));
      assert.equal(socketPayload.message.replyTo.senderName, 'Dr. Roy');
      assert.equal(socketPayload.message.forwardedFrom, 'Previous Thread');
      assert.deepEqual(socketPayload.message.reactions, {});
    } finally {
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces WhatsApp 1-reaction-per-user on react, toggles star, and hides message for me', async () => {
    process.env.JWT_SECRET = 'test_chat_reactions_secret_1234567890';
    const clientId = new mongoose.Types.ObjectId();
    const consultantId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const msgId = new mongoose.Types.ObjectId();

    const consultantSid = '4'.repeat(48);
    const consultantSecret = 'consultant-react-secret-1234567';
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    const convDoc = new Conversation({
      _id: convId,
      thought: new mongoose.Types.ObjectId(),
      client: clientId,
      clientName: 'Asha',
      consultant: consultantId,
      consultantName: 'Dr. Roy',
      messages: [
        {
          _id: msgId,
          sender: clientId,
          senderName: 'Asha',
          text: 'Check this update',
        },
      ],
    });
    convDoc.save = async () => convDoc;

    stubMethod(AuthSession, 'findOne', async ({ sid }) => {
      if (sid !== consultantSid) return null;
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
    });
    stubMethod(User, 'findById', () => ({
      _id: consultantId,
      name: 'Dr. Roy',
      role: 'consultant',
      avatar: '',
    }));
    stubMethod(Conversation, 'find', () => ({
      select: () => ({
        lean: async () => [{ _id: convId, client: clientId, consultant: consultantId }],
      }),
    }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => [],
    }));
    stubMethod(CallLog, 'findOne', async () => null);
    stubMethod(Conversation, 'findById', async () => convDoc);

    const server = http.createServer(app);
    const io = initSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    let consultantSocket;
    try {
      consultantSocket = ioClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: consultantSecret },
        reconnection: false,
      });
      await waitForSocketEvent(consultantSocket, 'connect');

      // 1. Non-participant blocked
      const forbiddenErr = await new Promise((resolve) => {
        conversationController.reactToMessage(
          {
            params: { conversationId: String(convId), messageId: String(msgId) },
            user: { _id: strangerId, role: 'user' },
            body: { emoji: '❤️' },
          },
          createMockRes(),
          resolve
        );
      });
      assert.equal(forbiddenErr.statusCode, 403);

      // 2. Client reacts with ❤️
      const reactedPromise1 = waitForSocketEvent(consultantSocket, 'message:reacted');
      const reactRes1 = createMockRes();
      await conversationController.reactToMessage(
        {
          params: { conversationId: String(convId), messageId: String(msgId) },
          user: { _id: clientId, id: String(clientId), role: 'user' },
          body: { emoji: '❤️' },
        },
        reactRes1,
        (err) => {
          throw err;
        }
      );
      assert.equal(reactRes1.statusCode, 200);
      assert.deepEqual(reactRes1.body.data.reactions, { '❤️': [String(clientId)] });
      const socketReacted1 = await reactedPromise1;
      assert.equal(socketReacted1.messageId, String(msgId));
      assert.deepEqual(socketReacted1.reactions, { '❤️': [String(clientId)] });

      // 3. Client switches reaction to 👍 -> ❤️ removed & empty key deleted
      const reactRes2 = createMockRes();
      await conversationController.reactToMessage(
        {
          params: { conversationId: String(convId), messageId: String(msgId) },
          user: { _id: clientId, id: String(clientId), role: 'user' },
          body: { emoji: '👍' },
        },
        reactRes2,
        (err) => {
          throw err;
        }
      );
      assert.deepEqual(reactRes2.body.data.reactions, { '👍': [String(clientId)] });
      assert.equal('❤️' in reactRes2.body.data.reactions, false);

      // 4. Client toggles 👍 off -> empty key deleted
      const reactRes3 = createMockRes();
      await conversationController.reactToMessage(
        {
          params: { conversationId: String(convId), messageId: String(msgId) },
          user: { _id: clientId, id: String(clientId), role: 'user' },
          body: { emoji: '👍' },
        },
        reactRes3,
        (err) => {
          throw err;
        }
      );
      assert.deepEqual(reactRes3.body.data.reactions, {});

      // 5. Star toggle on & off
      const starOnRes = createMockRes();
      await conversationController.toggleStarMessage(
        {
          params: { conversationId: String(convId), messageId: String(msgId) },
          user: { _id: clientId, id: String(clientId), role: 'user' },
        },
        starOnRes,
        (err) => {
          throw err;
        }
      );
      assert.equal(starOnRes.body.data.isStarred, true);

      const starOffRes = createMockRes();
      await conversationController.toggleStarMessage(
        {
          params: { conversationId: String(convId), messageId: String(msgId) },
          user: { _id: clientId, id: String(clientId), role: 'user' },
        },
        starOffRes,
        (err) => {
          throw err;
        }
      );
      assert.equal(starOffRes.body.data.isStarred, false);

      // 6. Hide for me
      const hideRes = createMockRes();
      await conversationController.hideMessageForMe(
        {
          params: { conversationId: String(convId), messageId: String(msgId) },
          user: { _id: clientId, id: String(clientId), role: 'user' },
        },
        hideRes,
        (err) => {
          throw err;
        }
      );
      assert.equal(hideRes.statusCode, 200);
      assert.deepEqual(hideRes.body.data, { messageId: String(msgId), hidden: true });
      assert.deepEqual(convDoc.messages[0].hiddenFor, [String(clientId)]);
    } finally {
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('validates replyTo, forwardedFrom, and emoji rules', async () => {
    const validSend = await runValidationChain(sendMessageRules, {
      params: { id: '507f1f77bcf86cd799439051' },
      body: {
        text: 'Hello',
        replyTo: { id: '123', senderName: 'Asha', text: 'Hi', hasAttachments: false },
        forwardedFrom: 'Asha',
      },
    });
    assert.equal(validSend.error, null);

    const invalidReact = await runValidationChain(reactMessageRules, {
      params: { id: '507f1f77bcf86cd799439051', messageId: '507f1f77bcf86cd799439052' },
      body: { emoji: '   ' },
    });
    assert.ok(invalidReact.error);
    assert.equal(invalidReact.error.statusCode, 400);
  });
});

describe('Optional Auth & Consultation Enhancements', () => {
  it('notifies preferred consultant directly via notification:new when Requested tag is present', async () => {
    process.env.JWT_SECRET = 'test_thought_notif_secret_1234567890';
    const consultantId = new mongoose.Types.ObjectId();
    const thoughtId = new mongoose.Types.ObjectId();
    const consultantSid = '5'.repeat(48);
    const consultantSecret = 'consultant-notif-secret-1234567';
    const consultantToken = jwt.sign(
      { id: String(consultantId), role: 'consultant', sid: consultantSid },
      process.env.JWT_SECRET
    );

    const createdNotifications = [];
    stubMethod(AuthSession, 'findOne', async ({ sid }) => {
      if (sid !== consultantSid) return null;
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
    });
    stubMethod(User, 'findById', () => ({
      _id: consultantId,
      name: 'Dr. Roy',
      role: 'consultant',
      avatar: '',
    }));
    stubMethod(Conversation, 'find', () => ({
      select: () => ({ lean: async () => [] }),
    }));
    stubMethod(CallLog, 'find', () => ({
      sort: async () => [],
    }));
    stubMethod(CallLog, 'findOne', async () => null);
    stubMethod(Thought, 'create', async (payload) => ({
      _id: thoughtId,
      ...payload,
      populate: async () => {},
    }));
    stubMethod(User, 'findOne', () => ({
      select: async () => ({ _id: consultantId, name: 'Dr. Roy', role: 'consultant' }),
    }));
    stubMethod(Notification, 'create', async (doc) => {
      const saved = { _id: new mongoose.Types.ObjectId(), ...doc };
      createdNotifications.push(saved);
      return saved;
    });

    const server = http.createServer(app);
    const io = initSocketServer(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    let consultantSocket;
    try {
      consultantSocket = ioClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        auth: { token: consultantToken, sid: consultantSid, tabSecret: consultantSecret },
        reconnection: false,
      });
      await waitForSocketEvent(consultantSocket, 'connect');

      const notifPromise = waitForSocketEvent(consultantSocket, 'notification:new');
      const res = createMockRes();
      await thoughtController.createThought(
        {
          body: {
            name: 'Asha',
            email: 'asha@example.com',
            title: 'Need strategic review',
            message: 'Looking for help on launch.',
            tags: ['business', 'Requested: Dr. Roy'],
          },
        },
        res,
        (err) => {
          throw err;
        }
      );

      assert.equal(res.statusCode, 201);
      const notifPayload = await notifPromise;
      assert.equal(String(notifPayload.notification.recipient), String(consultantId));
      assert.equal(notifPayload.notification.title, 'Direct Consultation Request');
      assert.equal(createdNotifications.length, 2);
    } finally {
      if (consultantSocket) consultantSocket.disconnect();
      await closeSocketServer(io);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('supports OTP-based password reset alongside backward-compatible mobile reset', async () => {
    process.env.JWT_SECRET = 'test_otp_secret_key_1234567890';
    process.env.EMAIL_PROVIDER = 'none';

    const userDoc = {
      _id: '507f1f77bcf86cd799439099',
      name: 'Asha',
      email: 'asha@example.com',
      password: 'oldPassword',
      resetPasswordOtpHash: null,
      resetPasswordOtpExpiresAt: null,
      resetPasswordOtpAttempts: 0,
      async save() {
        return this;
      },
    };

    stubMethod(User, 'findOne', () => ({
      select: async () => userDoc,
    }));
    stubMethod(AuthSession, 'updateMany', async () => ({ modifiedCount: 1 }));

    const otpReqRes = createMockRes();
    await authController.sendPasswordResetOtp(
      { body: { email: 'asha@example.com' } },
      otpReqRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(otpReqRes.statusCode, 200);
    assert.equal(otpReqRes.body.data.sent, true);
    assert.ok(userDoc.resetPasswordOtpHash);
    assert.ok(userDoc.resetPasswordOtpExpiresAt > new Date());

    // Wrong OTP is rejected and increments attempt count
    const wrongOtpErr = await new Promise((resolve) => {
      authController.resetPassword(
        {
          body: {
            email: 'asha@example.com',
            otp: '000000',
            newPassword: 'newStrongPassword123',
          },
        },
        createMockRes(),
        resolve
      );
    });
    assert.equal(wrongOtpErr.statusCode, 400);
    assert.equal(userDoc.resetPasswordOtpAttempts, 1);

    // Known valid OTP succeeds and clears OTP fields
    const crypto = require('crypto');
    const knownOtp = '654321';
    userDoc.resetPasswordOtpHash = crypto
      .createHash('sha256')
      .update(`asha@example.com:${knownOtp}:${process.env.JWT_SECRET}`)
      .digest('hex');
    userDoc.resetPasswordOtpExpiresAt = new Date(Date.now() + 60000);

    const resetOkRes = createMockRes();
    await authController.resetPassword(
      {
        body: {
          email: 'asha@example.com',
          otp: knownOtp,
          newPassword: 'newStrongPassword123',
        },
      },
      resetOkRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(resetOkRes.statusCode, 200);
    assert.equal(userDoc.password, 'newStrongPassword123');
    assert.equal(userDoc.resetPasswordOtpHash, null);
    assert.equal(userDoc.resetPasswordOtpExpiresAt, null);
    assert.equal(userDoc.resetPasswordOtpAttempts, 0);

    // Validators accept both OTP and legacy mobile flows, and reject missing both
    const sendOtpVal = await runValidationChain(sendPasswordResetOtpRules, {
      body: { email: 'asha@example.com' },
    });
    assert.equal(sendOtpVal.error, null);

    const otpResetVal = await runValidationChain(resetPasswordRules, {
      body: { email: 'asha@example.com', otp: '654321', newPassword: 'newStrongPassword123' },
    });
    assert.equal(otpResetVal.error, null);

    const legacyResetVal = await runValidationChain(resetPasswordRules, {
      body: { email: 'asha@example.com', mobile: '9876543210', newPassword: 'newStrongPassword123' },
    });
    assert.equal(legacyResetVal.error, null);

    const missingBothVal = await runValidationChain(resetPasswordRules, {
      body: { email: 'asha@example.com', newPassword: 'newStrongPassword123' },
    });
    assert.ok(missingBothVal.error);
    assert.equal(missingBothVal.error.statusCode, 400);
  });
});
