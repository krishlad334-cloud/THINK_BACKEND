const { Server } = require('socket.io');
const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');
const CallLog = require('../models/CallLog');
const { isOriginAllowed, corsOptions } = require('../config/cors');
const { resolveSessionFromCredentials } = require('../middleware/auth');
const { AppError } = require('../middleware/errorHandler');
const {
  userRoom,
  conversationRoom,
  setIO,
  registerSocketConnection,
  unregisterSocketConnection,
  getOnlineUserIds,
  emitToUser,
} = require('./ioRegistry');
const {
  OBJECT_ID_HEX_REGEX,
  ACTIVE_CALL_STATUSES,
  idsEqual,
  clearAllCallTimers,
  initiateCallSession,
  acceptCallSession,
  rejectCallSession,
  endCallSession,
  markCallConnected,
  updateCallMediaState,
  relayWebRTCSignal,
  handleUserDisconnected,
  handleUserSocketConnected,
} = require('../services/callService');

const extractSocketToken = (socket) => {
  const raw =
    socket.handshake?.auth?.token ||
    socket.handshake?.headers?.authorization ||
    socket.handshake?.query?.token ||
    '';

  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const bearerMatch = trimmed.match(/^Bearer\s+(\S+)$/i);
  return bearerMatch ? bearerMatch[1] : trimmed;
};

const extractSocketSid = (socket) => {
  const raw =
    socket.handshake?.auth?.sid ||
    socket.handshake?.headers?.['x-session-id'] ||
    socket.handshake?.query?.sid ||
    null;
  const trimmed = String(raw || '').trim();
  return trimmed || null;
};

const extractSocketTabSecret = (socket) => {
  const raw =
    socket.handshake?.auth?.tabSecret ||
    socket.handshake?.headers?.['x-tab-secret'] ||
    null;
  const trimmed = String(raw || '').trim();
  return trimmed || null;
};

const safeAck = (ack, payload) => {
  if (typeof ack === 'function') {
    ack(payload);
  }
};

const resolvePayloadCallId = (payload) =>
  String(
    payload?.callId ||
      payload?._id ||
      payload?.id ||
      payload?.call?.callId ||
      payload?.call?._id ||
      ''
  ).trim();

const withSocketHandler = (socket, eventName, handler) => async (payload = {}, ack) => {
  try {
    const data = await handler(payload || {});
    const ackPayload = { success: true, data: data ?? null };
    if (data && typeof data === 'object') {
      if (data.callId !== undefined) ackPayload.callId = data.callId;
      if (data.callerId !== undefined) ackPayload.callerId = data.callerId;
      if (data.calleeId !== undefined) ackPayload.calleeId = data.calleeId;
      if (data.conversationId !== undefined) ackPayload.conversationId = data.conversationId;
      if (data.thoughtId !== undefined) ackPayload.thoughtId = data.thoughtId;
      if (data.callType !== undefined) ackPayload.callType = data.callType;
      if (data.call !== undefined) ackPayload.call = data.call;
      if (data.busy !== undefined) ackPayload.busy = data.busy;
      if (data.code !== undefined) ackPayload.code = data.code;
      if (data.delivered !== undefined) ackPayload.delivered = data.delivered;
      if (data.unavailable !== undefined) ackPayload.unavailable = data.unavailable;
      if (data.calleeOnline !== undefined) ackPayload.calleeOnline = data.calleeOnline;
      if (data.ringTimeoutMs !== undefined) ackPayload.ringTimeoutMs = data.ringTimeoutMs;
      if (data.durationSeconds !== undefined) ackPayload.durationSeconds = data.durationSeconds;
      if (data.reason !== undefined) ackPayload.reason = data.reason;
    }
    safeAck(ack, ackPayload);
  } catch (err) {
    const statusCode = err?.statusCode || 500;
    const code = err?.data?.code || 'SOCKET_ERROR';
    const message = err?.message || 'Real-time request failed.';
    if (statusCode >= 500) {
      console.error(`[Socket Error:${eventName}]`, err);
    }
    const errorPayload = {
      success: false,
      event: eventName,
      statusCode,
      code,
      message,
      data: err?.data || null,
      ...(err?.data?.busy !== undefined ? { busy: Boolean(err.data.busy) } : {}),
      ...(err?.data?.callId !== undefined ? { callId: err.data.callId } : {}),
      ...(err?.data?.call !== undefined ? { call: err.data.call } : {}),
    };
    safeAck(ack, errorPayload);
    socket.emit('call:error', errorPayload);
    if (['call:initiate', 'call:invite', 'initiate-call'].includes(eventName)) {
      socket.emit('call-failed', {
        callId: errorPayload.callId || resolvePayloadCallId(payload) || null,
        reason: code,
        message,
      });
    }
  }
};

const getUserConversationPeers = async (user) => {
  if (!user?._id || mongoose.connection.readyState !== 1) {
    return { conversations: [], peerIds: [] };
  }

  const query =
    user.role === 'admin'
      ? {}
      : { $or: [{ client: user._id }, { consultant: user._id }] };

  const conversations = await Conversation.find(query).select('_id client consultant').lean();
  const peerSet = new Set();

  conversations.forEach((conv) => {
    if (conv.client && !idsEqual(conv.client, user._id)) {
      peerSet.add(String(conv.client));
    }
    if (conv.consultant && !idsEqual(conv.consultant, user._id)) {
      peerSet.add(String(conv.consultant));
    }
  });

  return { conversations, peerIds: [...peerSet] };
};

const initSocketServer = (httpServer) => {
  const io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || isOriginAllowed(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`CORS policy: Origin '${origin}' is not allowed.`), false);
      },
      credentials: true,
      methods: ['GET', 'POST'],
      allowedHeaders: corsOptions.allowedHeaders,
      maxAge: corsOptions.maxAge,
    },
    pingInterval: 25000,
    pingTimeout: 20000,
    maxHttpBufferSize: 1e6,
  });

  setIO(io);

  io.use(async (socket, next) => {
    try {
      const token = extractSocketToken(socket);
      if (!token) {
        const err = new Error('Authentication required for real-time calling.');
        err.data = { code: 'MISSING_AUTH_TOKEN' };
        return next(err);
      }

      const resolved = await resolveSessionFromCredentials({
        token,
        headerSid: extractSocketSid(socket),
        tabSecret: extractSocketTabSecret(socket),
        touchActivity: true,
      });

      if (!resolved?.user) {
        const err = new Error('User belonging to this token no longer exists.');
        err.data = { code: 'USER_NOT_FOUND' };
        return next(err);
      }

      socket.userId = String(resolved.user._id);
      socket.data.user = resolved.user;
      socket.data.userId = socket.userId;
      socket.data.sid = resolved.decoded?.sid || null;
      return next();
    } catch (err) {
      const authError = new Error(err.message || 'Socket authentication failed.');
      authError.data = { code: err?.data?.code || 'AUTH_FAILED', statusCode: err?.statusCode || 401 };
      return next(authError);
    }
  });

  io.on('connection', async (socket) => {
    const user = socket.data.user;
    const userId = String(user._id);

    socket.join(userRoom(userId));
    const { isFirstConnection } = registerSocketConnection(socket);

    try {
      const { conversations, peerIds } = await getUserConversationPeers(user);
      conversations.forEach((conv) => {
        socket.join(conversationRoom(conv._id));
      });

      if (isFirstConnection) {
        peerIds.forEach((peerId) => {
          emitToUser(peerId, 'presence:update', { userId, online: true });
        });
      }

      socket.emit('presence:snapshot', {
        onlineUserIds: getOnlineUserIds(peerIds),
      });

      await handleUserSocketConnected(socket);
    } catch (err) {
      console.warn('[Socket Init Warning]', err.message);
    }

    socket.on(
      'call:initiate',
      withSocketHandler(socket, 'call:initiate', async (payload) => {
        console.info('[CallTrace] socket call:initiate received', {
          callerId: socket.userId,
          calleeId: payload.calleeId || null,
          conversationId: payload.conversationId || null,
          thoughtId: payload.thoughtId || null,
          callType: payload.callType || 'video',
        });
        let result;
        try {
          result = await initiateCallSession({
            callerUser: user,
            conversationId: payload.conversationId,
            thoughtId: payload.thoughtId,
            calleeId: payload.calleeId,
            callType: payload.callType,
            participantName: payload.participantName,
            participantAvatar: payload.participantAvatar,
            offer: payload.offer || null,
            signalingMode: true,
          });
        } catch (err) {
          if (err?.data?.busy) {
            console.info('[CallTrace] socket call:initiate rejected (caller busy)', {
              callerId: socket.userId,
              activeCallId: err.data.callId || err.data.activeCallId || null,
            });
            throw new AppError('User is on another call', 409, {
              code: 'USER_BUSY',
              busy: true,
              callId: err.data.callId || err.data.activeCallId || null,
              call: err.data.call || null,
            });
          }
          throw err;
        }

        if (result.busy) {
          console.info('[CallTrace] socket call:initiate rejected (callee busy)', {
            callerId: socket.userId,
            calleeId: payload.calleeId || null,
            callId: result.call ? String(result.call._id) : null,
          });
          const busyErr = new AppError('User is on another call', 409, {
            code: 'USER_BUSY',
            busy: true,
            callId: result.call ? String(result.call._id) : null,
            call: result.call,
          });
          throw busyErr;
        }

        return {
          ...result,
          callId: result.call ? String(result.call._id) : null,
          busy: false,
          code: null,
        };
      })
    );

    socket.on(
      'call:ring-ack',
      withSocketHandler(socket, 'call:ring-ack', async (payload) => {
        const callId = resolvePayloadCallId(payload);
        if (!OBJECT_ID_HEX_REGEX.test(callId)) {
          throw new AppError('Invalid call ID format.', 400);
        }
        const call = await CallLog.findOne({
          _id: callId,
          callee: user._id,
          status: 'ringing',
        });
        if (!call) {
          return { acknowledged: false };
        }
        const serialized = typeof call.toJSON === 'function' ? call.toJSON() : call;
        const ringPayload = {
          callId: String(call._id),
          callerId: call.caller ? String(call.caller) : null,
          calleeId: call.callee ? String(call.callee) : null,
          conversationId: call.conversation ? String(call.conversation) : null,
          thoughtId: call.thought ? String(call.thought) : call.thoughtIdRaw || null,
          callType: call.callType || 'video',
          call: serialized,
          calleeOnline: true,
          delivered: true,
          acknowledged: true,
        };
        emitToUser(call.caller, 'call:ringing', ringPayload);
        emitToUser(call.caller, 'call-ringing', ringPayload);
        return {
          acknowledged: true,
          callId: String(call._id),
          callerId: ringPayload.callerId,
          calleeId: ringPayload.calleeId,
          conversationId: ringPayload.conversationId,
          thoughtId: ringPayload.thoughtId,
          callType: ringPayload.callType,
        };
      })
    );

    socket.on(
      'call:accept',
      withSocketHandler(socket, 'call:accept', async (payload) => {
        const targetCallId = resolvePayloadCallId(payload);
        console.info('[CallTrace] socket call:accept received', {
          callId: targetCallId,
          userId: socket.userId,
          socketId: socket.id,
        });
        const result = await acceptCallSession({
          callId: targetCallId,
          user,
          socketId: socket.id,
        });
        const acceptedCall = result.call;
        const connectedPayload = {
          callId: String(acceptedCall?._id || targetCallId),
          callerId: acceptedCall?.caller ? String(acceptedCall.caller) : null,
          calleeId: acceptedCall?.callee ? String(acceptedCall.callee) : null,
          conversationId: acceptedCall?.conversation ? String(acceptedCall.conversation) : null,
          thoughtId: acceptedCall?.thought
            ? String(acceptedCall.thought)
            : acceptedCall?.thoughtIdRaw || null,
          call: acceptedCall,
          callType: acceptedCall?.callType || null,
          status: acceptedCall?.status || 'accepted',
        };
        socket.emit('call:connected', connectedPayload);
        socket.emit('call-connected', connectedPayload);
        return {
          ...result,
          callerId: connectedPayload.callerId,
          calleeId: connectedPayload.calleeId,
          conversationId: connectedPayload.conversationId,
          thoughtId: connectedPayload.thoughtId,
          callType: connectedPayload.callType,
        };
      })
    );

    socket.on(
      'call:reject',
      withSocketHandler(socket, 'call:reject', (payload) =>
        rejectCallSession({
          callId: resolvePayloadCallId(payload),
          user,
          reason: payload.reason,
        })
      )
    );

    socket.on(
      'call:end',
      withSocketHandler(socket, 'call:end', async (payload) => {
        let targetCallId = resolvePayloadCallId(payload);
        console.info('[CallTrace] socket call:end received', {
          callId: targetCallId || null,
          userId: socket.userId,
          reason: payload.reason || null,
          durationSeconds: payload.durationSeconds ?? null,
        });
        if (!targetCallId) {
          const openCall = await CallLog.findOne({
            status: { $in: ACTIVE_CALL_STATUSES },
            $or: [{ caller: user._id }, { callee: user._id }],
          });
          if (!openCall) {
            return { callId: null, alreadyEnded: true };
          }
          targetCallId = String(openCall._id);
        }
        return endCallSession({
          callId: targetCallId,
          user,
          durationSeconds: payload.durationSeconds,
          reason: payload.reason,
        });
      })
    );

    socket.on(
      'call:offer',
      withSocketHandler(socket, 'call:offer', (payload) => {
        const offerSdp = payload?.sdp || payload?.offer;
        if (!offerSdp) {
          throw new AppError('WebRTC offer SDP is required.', 400);
        }
        return relayWebRTCSignal({
          callId: resolvePayloadCallId(payload),
          fromUser: user,
          eventName: 'call:offer',
          payload: {
            sdp: offerSdp,
            offer: offerSdp,
            isRenegotiation: Boolean(payload.isRenegotiation),
            iceRestart: Boolean(payload.iceRestart),
          },
        });
      })
    );

    socket.on(
      'call:answer',
      withSocketHandler(socket, 'call:answer', (payload) => {
        const answerSdp = payload?.sdp || payload?.answer;
        if (!answerSdp) {
          throw new AppError('WebRTC answer SDP is required.', 400);
        }
        return relayWebRTCSignal({
          callId: resolvePayloadCallId(payload),
          fromUser: user,
          eventName: 'call:answer',
          payload: { sdp: answerSdp, answer: answerSdp },
        });
      })
    );

    socket.on(
      'call:connected',
      withSocketHandler(socket, 'call:connected', (payload) =>
        markCallConnected({
          callId: resolvePayloadCallId(payload),
          user,
        })
      )
    );

    socket.on(
      'call:ice-candidate',
      withSocketHandler(socket, 'call:ice-candidate', (payload) => {
        if (
          !payload ||
          !Object.prototype.hasOwnProperty.call(payload, 'candidate') ||
          payload.candidate === undefined
        ) {
          throw new AppError('WebRTC ICE candidate is required.', 400);
        }
        return relayWebRTCSignal({
          callId: resolvePayloadCallId(payload),
          fromUser: user,
          eventName: 'call:ice-candidate',
          payload: { candidate: payload.candidate },
        });
      })
    );

    socket.on(
      'call:signal',
      withSocketHandler(socket, 'call:signal', (payload) => {
        const rawType = String(payload?.type || payload?.signalType || '')
          .trim()
          .toLowerCase();
        const inferredType =
          rawType ||
          (Object.prototype.hasOwnProperty.call(payload || {}, 'candidate') &&
          payload.candidate !== undefined
            ? 'candidate'
            : payload?.answer || payload?.sdp?.type === 'answer'
              ? 'answer'
              : payload?.offer || payload?.sdp?.type === 'offer'
                ? payload?.isRenegotiation
                  ? 'renegotiate'
                  : 'offer'
                : '');

        if (!['offer', 'answer', 'candidate', 'renegotiate'].includes(inferredType)) {
          throw new AppError(
            'Valid signal type (offer, answer, candidate, or renegotiate) is required.',
            400
          );
        }

        const signalPayload = { type: inferredType };
        if (payload?.sdp !== undefined) signalPayload.sdp = payload.sdp;
        if (payload?.offer !== undefined) signalPayload.offer = payload.offer;
        if (payload?.answer !== undefined) signalPayload.answer = payload.answer;
        if (Object.prototype.hasOwnProperty.call(payload || {}, 'candidate')) {
          signalPayload.candidate = payload.candidate;
        }
        if (payload?.isRenegotiation !== undefined || inferredType === 'renegotiate') {
          signalPayload.isRenegotiation =
            inferredType === 'renegotiate' ? true : Boolean(payload.isRenegotiation);
        }
        if (payload?.iceRestart !== undefined) {
          signalPayload.iceRestart = Boolean(payload.iceRestart);
        }
        if (payload?.data !== undefined) {
          signalPayload.data = payload.data;
        }

        if (
          inferredType !== 'candidate' &&
          !signalPayload.sdp &&
          !signalPayload.offer &&
          !signalPayload.answer &&
          !signalPayload.data
        ) {
          throw new AppError(`WebRTC ${inferredType} SDP payload is required.`, 400);
        }

        if (
          inferredType === 'candidate' &&
          !Object.prototype.hasOwnProperty.call(signalPayload, 'candidate')
        ) {
          throw new AppError('WebRTC ICE candidate is required.', 400);
        }

        return relayWebRTCSignal({
          callId: resolvePayloadCallId(payload),
          fromUser: user,
          eventName: 'call:signal',
          payload: signalPayload,
        });
      })
    );

    // Shared call contract aliases. Keep legacy colon events for existing web clients.
    const aliasEvents = {
      'call:invite': 'call:initiate',
      'initiate-call': 'call:initiate',
      'accept-call': 'call:accept',
      'reject-call': 'call:reject',
      'call-ended': 'call:end',
      'webrtc-offer': 'call:offer',
      'webrtc-answer': 'call:answer',
      'ice-candidate': 'call:ice-candidate',
    };
    Object.entries(aliasEvents).forEach(([alias, legacyEvent]) => {
      socket.on(alias, (...args) => {
        const listener = socket.listeners(legacyEvent)[0];
        if (listener) listener(...args);
      });
    });

    socket.on(
      'call:media-state',
      withSocketHandler(socket, 'call:media-state', (payload) =>
        updateCallMediaState({
          callId: resolvePayloadCallId(payload),
          userId: user._id,
          audioEnabled: payload.audioEnabled,
          videoEnabled: payload.videoEnabled,
        })
      )
    );

    socket.on(
      'call:upgrade-request',
      withSocketHandler(socket, 'call:upgrade-request', (payload) => {
        const requestedType =
          (payload.toCallType || payload.targetType) === 'audio' ? 'audio' : 'video';
        return relayWebRTCSignal({
          callId: resolvePayloadCallId(payload),
          fromUser: user,
          eventName: 'call:upgrade-request',
          payload: {
            targetType: requestedType,
            toCallType: requestedType,
          },
        });
      })
    );

    socket.on(
      'call:upgrade-response',
      withSocketHandler(socket, 'call:upgrade-response', (payload) => {
        const requestedType =
          (payload.toCallType || payload.targetType) === 'audio' ? 'audio' : 'video';
        return relayWebRTCSignal({
          callId: resolvePayloadCallId(payload),
          fromUser: user,
          eventName: 'call:upgrade-response',
          payload: {
            accepted: Boolean(payload.accepted),
            targetType: requestedType,
            toCallType: requestedType,
          },
        });
      })
    );

    socket.on(
      'conversation:join',
      withSocketHandler(socket, 'conversation:join', async (payload) => {
        const convId = String(payload.conversationId || '').trim();
        if (!OBJECT_ID_HEX_REGEX.test(convId)) {
          throw new AppError('Invalid conversation ID format.', 400);
        }
        const conversation = await Conversation.findById(convId).select('_id client consultant');
        if (!conversation) {
          throw new AppError('Conversation not found.', 404);
        }
        const allowed =
          user.role === 'admin' ||
          idsEqual(conversation.client, user._id) ||
          idsEqual(conversation.consultant, user._id);
        if (!allowed) {
          throw new AppError('You do not have permission to join this conversation.', 403);
        }
        socket.join(conversationRoom(conversation._id));
        return { conversationId: String(conversation._id), joined: true };
      })
    );

    const handleTypingEvent = (eventName) => async (payload = {}) => {
      const convId = String(payload.conversationId || '').trim();
      if (!OBJECT_ID_HEX_REGEX.test(convId)) return;
      const room = conversationRoom(convId);
      if (!socket.rooms.has(room)) return;
      socket.to(room).emit(eventName, {
        conversationId: convId,
        userId,
        userName: user.name || '',
      });
    };

    socket.on('typing:start', handleTypingEvent('typing:start'));
    socket.on('typing:stop', handleTypingEvent('typing:stop'));

    socket.on('presence:check', (payload = {}, ack) => {
      const ids = Array.isArray(payload.userIds) ? payload.userIds.slice(0, 100) : [];
      safeAck(ack, {
        success: true,
        data: { onlineUserIds: getOnlineUserIds(ids) },
      });
    });

    socket.on('disconnect', async () => {
      const { isLastConnection } = unregisterSocketConnection(socket);
      if (!isLastConnection) return;

      try {
        const { peerIds } = await getUserConversationPeers(user);
        peerIds.forEach((peerId) => {
          emitToUser(peerId, 'presence:update', { userId, online: false });
        });
        await handleUserDisconnected(user);
      } catch (err) {
        console.warn('[Socket Disconnect Cleanup Warning]', err.message);
      }
    });
  });

  return io;
};

const closeSocketServer = async (io) => {
  clearAllCallTimers();
  if (!io) {
    setIO(null);
    return;
  }
  await new Promise((resolve) => {
    io.close(() => {
      setIO(null);
      resolve();
    });
  });
};

module.exports = {
  initSocketServer,
  closeSocketServer,
};
