const CallLog = require('../models/CallLog');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { isExpoToken } = require('../services/pushService');
const { getWebRTCConfig, getCallTimingConfig } = require('../config/webrtc');
const { isUserOnline } = require('../realtime/ioRegistry');
const User = require('../models/User');
const {
  OBJECT_ID_HEX_REGEX,
  TERMINAL_CALL_STATUSES,
  isCallParticipant,
  initiateCallSession,
  acceptCallSession,
  rejectCallSession,
  endCallSession,
  getActiveCallForUser,
} = require('../services/callService');

const serializeCallForHistory = (call) => {
  const plain = typeof call?.toJSON === 'function' ? call.toJSON() : { ...call };
  const callerId =
    plain.callerId || (plain.caller ? String(plain.caller._id || plain.caller) : null);
  const calleeId =
    plain.calleeId || (plain.callee ? String(plain.callee._id || plain.callee) : null);
  const conversationId =
    plain.conversationId ||
    (plain.conversation ? String(plain.conversation._id || plain.conversation) : null);
  const thoughtId =
    plain.thoughtId ||
    (plain.thought ? String(plain.thought._id || plain.thought) : plain.thoughtIdRaw || null);

  return {
    ...plain,
    callId: plain.callId || (plain._id ? String(plain._id) : null),
    callerId,
    calleeId,
    conversationId,
    thoughtId,
    callType: plain.callType || 'video',
    status: plain.status || 'ended',
    durationSeconds: plain.durationSeconds ?? 0,
    createdAt: plain.createdAt || plain.startedAt || null,
  };
};

const getCalls = async (req, res, next) => {
  try {
    const filter = {
      $or: [
        { participants: req.user._id },
        { caller: req.user._id },
        { callee: req.user._id },
      ],
    };

    if (req.query.conversationId && OBJECT_ID_HEX_REGEX.test(String(req.query.conversationId))) {
      filter.conversation = String(req.query.conversationId);
    }
    if (req.query.thoughtId) {
      const rawThoughtId = String(req.query.thoughtId).trim();
      if (OBJECT_ID_HEX_REGEX.test(rawThoughtId)) {
        filter.thought = rawThoughtId;
      } else if (rawThoughtId) {
        filter.thoughtIdRaw = rawThoughtId;
      }
    }

    const rawPage = Number(req.query.page);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.round(rawLimit)) : 50;
    const skip = (page - 1) * limit;

    const [calls, total] = await Promise.all([
      CallLog.find(filter).sort({ startedAt: -1 }).skip(skip).limit(limit),
      CallLog.countDocuments(filter),
    ]);

    return sendResponse(res, 200, 'Call logs fetched successfully.', {
      calls: calls.map(serializeCallForHistory),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    return next(err);
  }
};

const buildNormalizedCallFields = (call) => {
  if (!call) return {};
  const serialized = typeof call.toJSON === 'function' ? call.toJSON() : call;
  const callerId = serialized.callerId || (serialized.caller ? String(serialized.caller._id || serialized.caller) : null);
  const calleeId = serialized.calleeId || (serialized.callee ? String(serialized.callee._id || serialized.callee) : null);
  const conversationId =
    serialized.conversationId ||
    (serialized.conversation ? String(serialized.conversation._id || serialized.conversation) : null);
  const thoughtId =
    serialized.thoughtId ||
    (serialized.thought
      ? String(serialized.thought._id || serialized.thought)
      : serialized.thoughtIdRaw || null);
  return {
    callId: serialized.callId || (serialized._id ? String(serialized._id) : null),
    caller: serialized.caller || null,
    callee: serialized.callee || null,
    callerId,
    calleeId,
    conversationId,
    thoughtId,
    callType: serialized.callType || 'video',
    status: serialized.status || 'active',
    startedAt: serialized.startedAt || null,
    acceptedAt: serialized.acceptedAt || null,
    endedAt: serialized.endedAt || null,
    createdAt: serialized.createdAt || serialized.startedAt || null,
    durationSeconds: serialized.durationSeconds ?? 0,
    ringTimeoutMs: getCallTimingConfig().ringTimeoutMs,
  };
};

const getIceServers = async (req, res, next) => {
  try {
    const config = await getWebRTCConfig({ userId: req.user?._id || null });
    return sendResponse(res, 200, 'WebRTC ICE server configuration fetched.', {
      iceServers: config.iceServers,
      hasTurn: config.hasTurn,
      ringTimeoutMs: config.ringTimeoutMs,
    });
  } catch (err) {
    return next(err);
  }
};

const getActiveCall = async (req, res, next) => {
  try {
    const state = await getActiveCallForUser(req.user._id);
    return sendResponse(res, 200, 'Active call state fetched.', {
      ...(state.activeCall ? buildNormalizedCallFields(state.activeCall) : {}),
      ...state,
      ringTimeoutMs: getCallTimingConfig().ringTimeoutMs,
    });
  } catch (err) {
    return next(err);
  }
};

const getPresence = async (req, res, next) => {
  try {
    const userId = String(req.params.userId || '').trim();
    return sendResponse(res, 200, 'User presence fetched.', {
      userId,
      online: isUserOnline(userId),
    });
  } catch (err) {
    return next(err);
  }
};

const registerDeviceToken = async (req, res, next) => {
  try {
    const token = String(req.body?.token || req.body?.fcmToken || '').trim();
    if (!token || token.length > 4096) {
      return next(new AppError('A valid FCM device token is required.', 400));
    }
    const provider = isExpoToken(token) ? 'expo' : 'fcm';
    const platform = String(req.body?.platform || 'unknown').trim().toLowerCase();
    const safePlatform = ['ios', 'android', 'web', 'expo', 'unknown'].includes(platform)
      ? platform
      : 'unknown';

    await User.updateOne({ _id: req.user._id }, { $pull: { pushTokens: { token } } }).catch(
      () => {}
    );
    await User.findByIdAndUpdate(req.user._id, {
      ...(provider !== 'expo' ? { $addToSet: { fcmTokens: token } } : {}),
      $push: {
        pushTokens: {
          $each: [{ token, platform: safePlatform, provider, updatedAt: new Date() }],
          $slice: -20,
        },
      },
    });
    return sendResponse(res, 200, 'Device token registered.', { registered: true });
  } catch (err) {
    return next(err);
  }
};

const getCallById = async (req, res, next) => {
  try {
    const call = await CallLog.findById(req.params.id);
    if (!call) {
      return next(new AppError('Call log not found.', 404));
    }

    if (!isCallParticipant(call, req.user)) {
      return next(new AppError('You do not have permission to view this call.', 403));
    }

    return sendResponse(res, 200, 'Call session fetched.', {
      call,
      ...buildNormalizedCallFields(call),
    });
  } catch (err) {
    return next(err);
  }
};

const initiateCall = async (req, res, next) => {
  try {
    const result = await initiateCallSession({
      callerUser: req.user,
      conversationId: req.body.conversationId,
      thoughtId: req.body.thoughtId,
      calleeId: req.body.calleeId,
      callType: req.body.callType,
      participantName: req.body.participantName,
      participantAvatar: req.body.participantAvatar,
      offer: req.body.offer || null,
      signalingMode: true,
    });

    if (result.busy) {
      return next(
        new AppError('User is currently on another call.', 409, {
          code: 'CALLEE_BUSY',
          busy: true,
          ...buildNormalizedCallFields(result.call),
          call: result.call,
        })
      );
    }

    return sendResponse(res, 201, 'Call initiated and ringing recipient.', {
      ...buildNormalizedCallFields(result.call),
      call: result.call,
      calleeOnline: result.calleeOnline,
      ringTimeoutMs: result.ringTimeoutMs,
    });
  } catch (err) {
    return next(err);
  }
};

const startCall = async (req, res, next) => {
  try {
    const hasExplicitTarget = Boolean(req.body.conversationId || req.body.calleeId);
    const isTerminalStatus = TERMINAL_CALL_STATUSES.has(req.body.status);
    const forceLegacyLog =
      isTerminalStatus || req.body.status === 'active' || req.body.signaling === false;
    const signalingMode = !forceLegacyLog && (hasExplicitTarget || req.body.signaling === true);

    const result = await initiateCallSession({
      callerUser: req.user,
      conversationId: req.body.conversationId,
      thoughtId: req.body.thoughtId,
      calleeId: req.body.calleeId,
      callType: req.body.callType,
      participantName: req.body.participantName,
      participantAvatar: req.body.participantAvatar,
      offer: req.body.offer || null,
      signalingMode,
      legacyActiveLog: forceLegacyLog,
      legacyStatus: req.body.status || 'active',
      legacyDurationSeconds: req.body.durationSeconds ?? 0,
      legacyReason: req.body.reason || '',
    });

    if (result.busy) {
      return next(
        new AppError('User is currently on another call.', 409, {
          code: 'CALLEE_BUSY',
          busy: true,
          ...buildNormalizedCallFields(result.call),
          call: result.call,
        })
      );
    }

    const message =
      result.call.status === 'ringing'
        ? 'Call initiated and ringing recipient.'
        : 'Call session started.';

    return sendResponse(res, 201, message, {
      ...buildNormalizedCallFields(result.call),
      call: result.call,
      calleeOnline: result.calleeOnline,
      ringTimeoutMs: result.ringTimeoutMs,
    });
  } catch (err) {
    return next(err);
  }
};

const acceptCall = async (req, res, next) => {
  try {
    const socketId = String(req.headers?.['x-socket-id'] || req.body?.socketId || '').trim() || null;
    const result = await acceptCallSession({
      callId: req.params.id,
      user: req.user,
      socketId,
    });

    return sendResponse(res, 200, 'Call accepted.', {
      ...buildNormalizedCallFields(result.call),
      call: result.call,
      alreadyActive: result.alreadyActive,
      pendingOffer: result.pendingOffer || null,
    });
  } catch (err) {
    return next(err);
  }
};

const rejectCall = async (req, res, next) => {
  try {
    const result = await rejectCallSession({
      callId: req.params.id,
      user: req.user,
      reason: req.body?.reason,
    });

    return sendResponse(res, 200, 'Call declined.', {
      ...buildNormalizedCallFields(result.call),
      call: result.call,
      alreadyEnded: result.alreadyEnded,
    });
  } catch (err) {
    return next(err);
  }
};

const endCall = async (req, res, next) => {
  try {
    const result = await endCallSession({
      callId: req.params.id,
      user: req.user,
      durationSeconds: req.body?.durationSeconds,
      reason: req.body?.reason,
    });

    return sendResponse(res, 200, 'Call session saved.', {
      ...buildNormalizedCallFields(result.call),
      call: result.call,
      alreadyEnded: result.alreadyEnded,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getCalls,
  getIceServers,
  getActiveCall,
  getPresence,
  registerDeviceToken,
  getCallById,
  initiateCall,
  startCall,
  acceptCall,
  rejectCall,
  endCall,
};
