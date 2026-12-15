const CallLog = require('../models/CallLog');
const Conversation = require('../models/Conversation');
const Thought = require('../models/Thought');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { AppError } = require('../middleware/errorHandler');
const { getCallTimingConfig } = require('../config/webrtc');
const { dispatchPushNotification } = require('./pushService');
const {
  callRoom,
  emitToCall,
  emitToConversation,
  emitToUser,
  isUserOnline,
  joinRoomForUserSockets,
  leaveRoomForUserSockets,
} = require('../realtime/ioRegistry');

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const ACTIVE_CALL_STATUSES = ['ringing', 'accepted', 'connecting', 'connected', 'active'];
const ACCEPTED_OR_ACTIVE_CALL_STATUSES = new Set([
  'accepted',
  'connecting',
  'connected',
  'active',
]);
const TERMINAL_CALL_STATUSES = new Set([
  'ended',
  'rejected',
  'missed',
  'cancelled',
  'busy',
  'failed',
]);

const ringTimers = new Map(); // Map<callIdStr, Timeout>
const disconnectTimers = new Map(); // Map<userIdStr, Timeout>
const pendingOffers = new Map(); // Map<callIdStr, { sdp, fromUserId }>
// Ephemeral signaling state only. SDP and ICE are never persisted.
const callSessions = new Map();

const extractIdString = (val) => {
  if (!val) return '';
  if (typeof val === 'object' && val._id) return String(val._id);
  return String(val);
};

const idsEqual = (a, b) => {
  const idA = extractIdString(a);
  const idB = extractIdString(b);
  return Boolean(idA && idB && idA === idB);
};

const normalizeRoleForChat = (role) => (role === 'user' ? 'client' : role || 'client');

const toUserSummary = (user) => {
  if (!user) return null;
  const id = extractIdString(user._id || user.id);
  return {
    _id: id,
    id,
    name: user.name || '',
    avatar: user.avatar || '',
    role: normalizeRoleForChat(user.role),
  };
};

const isCallParticipant = (call, user) => {
  if (!call || !user) return false;
  if (user.role === 'admin') return true;
  if (
    idsEqual(call.caller || call.callerId, user._id) ||
    idsEqual(call.callee || call.calleeId, user._id)
  ) {
    return true;
  }
  if (Array.isArray(call.participants)) {
    return call.participants.some((id) => idsEqual(id, user._id));
  }
  return false;
};

const getPeerUserId = (call, currentUserId) => {
  if (!call || !currentUserId) return null;
  const callerId = extractIdString(call.caller || call.callerId);
  const calleeId = extractIdString(call.callee || call.calleeId);
  const currentId = extractIdString(currentUserId);
  if (!currentId) return null;
  if (callerId && callerId === currentId) return calleeId || null;
  if (calleeId && calleeId === currentId) return callerId || null;
  return null;
};

const formatDurationText = (seconds = 0) => {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  }
  if (mins > 0) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  return `${secs}s`;
};

const buildCallChatSummaryText = (call) => {
  const label = call.callType === 'audio' ? 'Audio call' : 'Video call';
  switch (call.status) {
    case 'ended':
      return `${label} • ${formatDurationText(call.durationSeconds)}`;
    case 'missed':
      return `Missed ${label.toLowerCase()}`;
    case 'rejected':
      return `${label} declined`;
    case 'cancelled':
      return `Cancelled ${label.toLowerCase()}`;
    case 'busy':
      return `${label} • No answer (busy)`;
    case 'failed':
      return `${label} failed to connect`;
    default:
      return label;
  }
};

const clearRingTimer = (callId) => {
  const key = String(callId || '');
  const timer = ringTimers.get(key);
  let cleared = false;
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(key);
    cleared = true;
  }
  pendingOffers.delete(key);
  const session = callSessions.get(key);
  if (session?.timers) session.timers.ring = null;
  return cleared;
};

const clearDisconnectTimer = (userId) => {
  const key = String(userId || '');
  const timer = disconnectTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(key);
  }
};

const clearAllCallTimers = () => {
  ringTimers.forEach((timer) => clearTimeout(timer));
  ringTimers.clear();
  disconnectTimers.forEach((timer) => clearTimeout(timer));
  disconnectTimers.clear();
  pendingOffers.clear();
  callSessions.clear();
};

const emitContractEvent = (userId, eventName, payload, options = {}) => {
  emitToUser(userId, eventName, payload, options);
  const aliases = {
    'call:incoming': 'incoming-call', 'call:ringing': 'call-ringing',
    'call:accepted': 'call-accepted', 'call:rejected': 'call-rejected',
    'call:ended': 'call-ended', 'call:missed': 'call-failed',
    'call:offer': 'webrtc-offer', 'call:answer': 'webrtc-answer',
    'call:ice-candidate': 'ice-candidate',
  };
  if (aliases[eventName]) emitToUser(userId, aliases[eventName], payload, options);
};

const sendBackgroundCallPush = ({ user, callId, conversationId = null, thoughtId = null, caller, callType }) => {
  const targetId = extractIdString(user?._id || user);
  if (!targetId) return;
  const label = callType === 'audio' ? 'Audio' : 'Video';
  void dispatchPushNotification({
    userId: targetId,
    user: typeof user === 'object' ? user : null,
    title: `Incoming ${label} Call`,
    body: `${caller?.name || 'Someone'} is calling you`,
    priority: 'high',
    channelId: 'calls',
    onlyWhenOffline: true,
    data: {
      type: 'incoming_call',
      callId: String(callId),
      conversationId: conversationId ? String(conversationId) : null,
      thoughtId: thoughtId ? String(thoughtId) : null,
      callType,
      callerId: extractIdString(caller?._id),
      callerName: caller?.name || '',
      callerAvatar: caller?.avatar || '',
    },
  }).catch(() => {});
};

const getStaleCallCutoff = () => {
  const { ringTimeoutMs } = getCallTimingConfig();
  return new Date(Date.now() - (ringTimeoutMs + 10000));
};

const isStaleAbandonedCall = (call, staleCutoff = getStaleCallCutoff()) => {
  if (!call || TERMINAL_CALL_STATUSES.has(call.status)) return false;
  const startedAtMs = call.startedAt ? new Date(call.startedAt).getTime() : 0;
  if (!startedAtMs || Number.isNaN(startedAtMs)) return false;
  if (call.status === 'ringing') {
    return startedAtMs < staleCutoff.getTime();
  }
  if (['accepted', 'connecting'].includes(call.status)) {
    return !call.connectedAt && startedAtMs < staleCutoff.getTime();
  }
  if (['connected', 'active'].includes(call.status)) {
    return !call.connectedAt && startedAtMs < staleCutoff.getTime();
  }
  return false;
};

const expireStaleCalls = async () => {
  const staleCutoff = getStaleCallCutoff();
  const now = new Date();

  await Promise.all([
    CallLog.updateMany(
      {
        status: 'ringing',
        startedAt: { $lt: staleCutoff },
      },
      {
        $set: {
          status: 'missed',
          endedAt: now,
          endReason: 'missed_timeout',
          durationSeconds: 0,
        },
      }
    ).catch(() => {}),
    CallLog.updateMany(
      {
        status: { $in: ['accepted', 'connecting', 'connected', 'active'] },
        connectedAt: null,
        startedAt: { $lt: staleCutoff },
      },
      {
        $set: {
          status: 'failed',
          endedAt: now,
          endReason: 'stale_abandoned',
          durationSeconds: 0,
        },
      }
    ).catch(() => {}),
  ]);

  callSessions.forEach((session, key) => {
    if (
      session?.createdAt &&
      new Date(session.createdAt).getTime() < staleCutoff.getTime() &&
      ['ringing', 'accepted', 'connecting'].includes(session.status)
    ) {
      clearRingTimer(key);
      callSessions.delete(key);
    }
  });
};

const findActiveCallForBusyCheck = async (userId) => {
  const existing = await CallLog.findOne({
    status: { $in: ACTIVE_CALL_STATUSES },
    $or: [{ caller: userId }, { callee: userId }],
  });
  if (!existing) return null;

  if (isStaleAbandonedCall(existing)) {
    const isRinging = existing.status === 'ringing';
    await CallLog.updateOne(
      { _id: existing._id, status: existing.status },
      {
        $set: {
          status: isRinging ? 'missed' : 'failed',
          endedAt: new Date(),
          endReason: isRinging ? 'missed_timeout' : 'stale_abandoned',
          durationSeconds: 0,
        },
      }
    ).catch(() => {});
    clearRingTimer(existing._id);
    callSessions.delete(String(existing._id));
    return null;
  }

  return existing;
};

const emitCallLifecycleEvent = (call, eventName, extraPayload = {}) => {
  if (!call) return;
  const serializedCall = typeof call.toJSON === 'function' ? call.toJSON() : call;
  const defaultReason = call.endReason || '';
  const callerId = call.caller ? extractIdString(call.caller) : null;
  const calleeId = call.callee ? extractIdString(call.callee) : null;
  const payload = {
    callId: String(call._id),
    call: serializedCall,
    conversationId: call.conversation ? extractIdString(call.conversation) : null,
    thoughtId: call.thought ? extractIdString(call.thought) : call.thoughtIdRaw || null,
    caller: callerId,
    callee: calleeId,
    callerId,
    calleeId,
    callType: call.callType,
    status: call.status,
    startedAt: call.startedAt || null,
    acceptedAt: call.acceptedAt || null,
    ringTimeoutMs: getCallTimingConfig().ringTimeoutMs,
    durationSeconds: call.durationSeconds || 0,
    reason: extraPayload.reason ?? defaultReason,
    endReason: extraPayload.endReason ?? defaultReason,
    ...extraPayload,
  };

  if (eventName === 'call:ended') {
    console.info('[CallTrace] call:ended emitted', {
      callId: payload.callId,
      callerId,
      calleeId,
      status: payload.status,
      reason: payload.reason || payload.endReason || 'unknown',
      durationSeconds: payload.durationSeconds,
      endedBy: payload.endedBy?._id || payload.endedBy?.id || (call.endedBy ? extractIdString(call.endedBy) : null),
    });
  }

  if (callerId) emitContractEvent(callerId, eventName, payload);
  if (calleeId) emitContractEvent(calleeId, eventName, payload);
  emitToCall(call._id, eventName, payload);
};

const cleanupCallRooms = (call) => {
  if (!call?._id) return;
  const room = callRoom(call._id);
  if (call.caller) leaveRoomForUserSockets(call.caller, room);
  if (call.callee) leaveRoomForUserSockets(call.callee, room);
};

const createMissedCallNotification = async (call) => {
  if (!call?.callee || !call?.caller) return;
  const label = call.callType === 'audio' ? 'Audio Call' : 'Video Call';
  const callerName = call.callerName || call.participantName || 'Someone';

  await Notification.create({
    recipient: call.callee,
    recipientRole: null,
    title: `Missed ${label}`,
    message: `${callerName} tried to reach you via ${label.toLowerCase()}.`,
    type: 'missed_call',
    thought: call.thought || null,
    conversation: call.conversation || null,
  })
    .then((notification) => {
      emitToUser(call.callee, 'notification:new', { notification });
    })
    .catch((err) => console.warn('[Call Notification Error]', err.message));
};

const recordCallMessageInConversation = async (call) => {
  if (!call?.conversation) return null;

  try {
    const newMessage = {
      sender: call.caller || null,
      senderName: call.callerName || 'System',
      senderAvatar: call.callerAvatar || '',
      senderRole: 'system',
      text: buildCallChatSummaryText(call),
      attachments: [],
      isRead: call.status !== 'missed',
      messageType: 'call',
      callEvent: {
        callId: call._id,
        callType: call.callType,
        status: call.status,
        durationSeconds: call.durationSeconds || 0,
        callerId: call.caller || null,
        calleeId: call.callee || null,
        endedBy: call.endedBy || null,
        endReason: call.endReason || '',
      },
    };

    const updatedConversation = await Conversation.findByIdAndUpdate(
      call.conversation,
      { $push: { messages: newMessage } },
      { returnDocument: 'after', runValidators: true }
    ).populate('thought', 'title category status urgency');

    if (!updatedConversation) return null;

    const savedMsg = updatedConversation.messages[updatedConversation.messages.length - 1];
    const eventPayload = {
      conversationId: String(updatedConversation._id),
      message: savedMsg,
      conversation: updatedConversation,
    };

    emitToConversation(updatedConversation._id, 'message:new', eventPayload);
    if (updatedConversation.client) emitToUser(updatedConversation.client, 'message:new', eventPayload);
    if (updatedConversation.consultant) {
      emitToUser(updatedConversation.consultant, 'message:new', eventPayload);
    }

    return savedMsg;
  } catch (err) {
    console.warn('[Call Chat Log Error]', err.message);
    return null;
  }
};

const backfillConversationClientIfPossible = async (conversation) => {
  if (!conversation || conversation.client || !conversation.thought) return null;

  const thought = await Thought.findById(conversation.thought).select('user email');
  if (!thought) return null;

  let clientId = thought.user || null;
  if (!clientId && thought.email) {
    const matchedUser = await User.findOne({ email: thought.email.toLowerCase() }).select('_id');
    if (matchedUser) clientId = matchedUser._id;
  }

  if (!clientId) return null;

  await Promise.all([
    Conversation.updateOne(
      { _id: conversation._id, client: null },
      { $set: { client: clientId } }
    ).catch(() => {}),
    Thought.updateOne(
      { _id: thought._id, user: null },
      { $set: { user: clientId } }
    ).catch(() => {}),
  ]);

  conversation.client = clientId;
  return clientId;
};

const resolveConversationAndCallee = async ({
  callerUser,
  conversationId,
  thoughtId,
  calleeId,
}) => {
  const cleanConvId = String(conversationId || '').trim();
  const cleanThoughtId = String(thoughtId || '').trim();
  const cleanCalleeId = String(calleeId || '').trim();

  let conversation = null;
  if (cleanConvId) {
    if (!OBJECT_ID_HEX_REGEX.test(cleanConvId)) {
      throw new AppError('Invalid conversationId format.', 400);
    }
    conversation = await Conversation.findById(cleanConvId);
    if (!conversation) {
      throw new AppError('Conversation not found.', 404);
    }
  } else if (OBJECT_ID_HEX_REGEX.test(cleanThoughtId)) {
    conversation = await Conversation.findOne({ thought: cleanThoughtId });
  }

  let targetCalleeId = cleanCalleeId || null;

  if (conversation) {
    await backfillConversationClientIfPossible(conversation);

    const isParticipant =
      callerUser.role === 'admin' ||
      idsEqual(conversation.client, callerUser._id) ||
      idsEqual(conversation.consultant, callerUser._id);

    if (!isParticipant) {
      throw new AppError('You do not have permission to start a call in this conversation.', 403);
    }

    if (idsEqual(conversation.client, callerUser._id)) {
      targetCalleeId = String(conversation.consultant);
    } else if (idsEqual(conversation.consultant, callerUser._id)) {
      if (!conversation.client) {
        throw new AppError(
          'The client has not linked an authenticated account to receive live calls yet.',
          400,
          { code: 'CALLEE_UNREGISTERED' }
        );
      }
      targetCalleeId = String(conversation.client);
    } else if (!targetCalleeId) {
      targetCalleeId = conversation.consultant
        ? String(conversation.consultant)
        : conversation.client
          ? String(conversation.client)
          : null;
    }
  }

  let calleeUser = null;
  if (targetCalleeId) {
    if (!OBJECT_ID_HEX_REGEX.test(targetCalleeId)) {
      throw new AppError('Invalid calleeId format.', 400);
    }
    calleeUser = await User.findById(targetCalleeId).select('name email role avatar');
    if (!calleeUser) {
      throw new AppError('Call recipient not found.', 404);
    }
    if (idsEqual(calleeUser._id, callerUser._id)) {
      throw new AppError('You cannot call yourself.', 400, { code: 'SELF_CALL_NOT_ALLOWED' });
    }
  }

  const resolvedThoughtId =
    conversation?.thought ||
    (OBJECT_ID_HEX_REGEX.test(cleanThoughtId) ? cleanThoughtId : null);

  return {
    conversation,
    thoughtId: resolvedThoughtId,
    thoughtIdRaw: cleanThoughtId,
    calleeUser,
  };
};

const handleRingTimeout = async (callId) => {
  const key = String(callId || '');
  const session = callSessions.get(key);
  if (session && session.status !== 'ringing') {
    clearRingTimer(key);
    console.info('[CallTrace] ring timeout skipped; call already past ringing', {
      callId: key,
      sessionStatus: session.status,
    });
    return null;
  }

  clearRingTimer(key);

  const missedCall = await CallLog.findOneAndUpdate(
    { _id: callId, status: 'ringing' },
    {
      $set: {
        status: 'missed',
        endedAt: new Date(),
        endReason: 'missed_timeout',
        durationSeconds: 0,
      },
    },
    { returnDocument: 'after' }
  );

  if (!missedCall || missedCall.status !== 'missed') {
    console.info('[CallTrace] ring timeout skipped; DB call no longer ringing', {
      callId: key,
      dbStatus: missedCall?.status || null,
    });
    return null;
  }

  callSessions.delete(key);

  cleanupCallRooms(missedCall);
  emitCallLifecycleEvent(missedCall, 'call:missed', { reason: 'missed_timeout' });
  emitCallLifecycleEvent(missedCall, 'call:ended', {
    reason: 'missed_timeout',
    endReason: 'missed_timeout',
  });

  await Promise.all([
    recordCallMessageInConversation(missedCall),
    createMissedCallNotification(missedCall),
  ]);

  return missedCall;
};

const scheduleRingTimeout = (callId, timeoutMs) => {
  const key = String(callId || '');
  const session = callSessions.get(key);
  if (session && session.status !== 'ringing') return;

  clearRingTimer(key);
  const timer = setTimeout(() => {
    handleRingTimeout(callId).catch((err) => {
      console.warn('[Ring Timeout Error]', err.message);
    });
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  ringTimers.set(key, timer);
  if (session) session.timers.ring = timer;
};

const initiateCallSession = async ({
  callerUser,
  conversationId,
  thoughtId,
  calleeId,
  callType = 'video',
  participantName = '',
  participantAvatar = '',
  offer = null,
  signalingMode = true,
  legacyActiveLog = false,
  legacyStatus = 'active',
  legacyDurationSeconds = 0,
  legacyReason = '',
}) => {
  const normalizedType = callType === 'audio' ? 'audio' : 'video';
  const context = await resolveConversationAndCallee({
    callerUser,
    conversationId,
    thoughtId,
    calleeId,
  });

  const normalizedLegacyStatus = TERMINAL_CALL_STATUSES.has(legacyStatus)
    ? legacyStatus
    : 'active';
  const normalizedLegacyDuration = Number.isFinite(Number(legacyDurationSeconds))
    ? Math.max(0, Number(legacyDurationSeconds))
    : 0;

  // Preserve pure call-history log behavior for legacy callers without a peer/conversation
  if (!context.calleeUser) {
    if (signalingMode) {
      throw new AppError(
        'A conversationId, thoughtId with an active consultation, or calleeId is required to place a call.',
        400
      );
    }

    const now = new Date();
    const legacyCall = await CallLog.create({
      caller: callerUser._id,
      participants: [callerUser._id],
      conversation: context.conversation?._id || null,
      thought: context.thoughtId,
      thoughtIdRaw: context.thoughtIdRaw,
      callerName: callerUser.name || '',
      callerAvatar: callerUser.avatar || '',
      participantName: String(participantName || '').trim(),
      participantAvatar: String(participantAvatar || '').trim().slice(0, 1000000),
      callType: normalizedType,
      status: normalizedLegacyStatus,
      startedAt: now,
      acceptedAt: normalizedLegacyStatus === 'active' ? now : null,
      endedAt: TERMINAL_CALL_STATUSES.has(normalizedLegacyStatus) ? now : null,
      endReason: String(legacyReason || '').trim().slice(0, 80),
      durationSeconds: normalizedLegacyDuration,
    });

    return {
      busy: false,
      calleeOnline: false,
      delivered: false,
      unavailable: false,
      ringTimeoutMs: getCallTimingConfig().ringTimeoutMs,
      call: legacyCall,
    };
  }

  if (legacyActiveLog) {
    const now = new Date();
    const activeLog = await CallLog.create({
      caller: callerUser._id,
      callee: context.calleeUser._id,
      participants: [callerUser._id, context.calleeUser._id],
      conversation: context.conversation?._id || null,
      thought: context.thoughtId,
      thoughtIdRaw: context.thoughtIdRaw,
      callerName: callerUser.name || '',
      callerAvatar: callerUser.avatar || '',
      calleeName: context.calleeUser.name || '',
      calleeAvatar: context.calleeUser.avatar || '',
      participantName: String(participantName || context.calleeUser.name || '').trim(),
      participantAvatar: String(participantAvatar || context.calleeUser.avatar || '')
        .trim()
        .slice(0, 1000000),
      callType: normalizedType,
      status: normalizedLegacyStatus,
      startedAt: now,
      acceptedAt: normalizedLegacyStatus === 'active' ? now : null,
      endedAt: TERMINAL_CALL_STATUSES.has(normalizedLegacyStatus) ? now : null,
      endReason: String(legacyReason || '').trim().slice(0, 80),
      durationSeconds: normalizedLegacyDuration,
    });

    return {
      busy: false,
      calleeOnline: isUserOnline(context.calleeUser._id),
      delivered: false,
      unavailable: false,
      ringTimeoutMs: getCallTimingConfig().ringTimeoutMs,
      call: activeLog,
    };
  }

  await expireStaleCalls();

  // Check if caller already has an active/ringing call
  const existingCallerCall = await findActiveCallForBusyCheck(callerUser._id);
  if (existingCallerCall) {
    const existingSerialized =
      typeof existingCallerCall.toJSON === 'function'
        ? existingCallerCall.toJSON()
        : existingCallerCall;
    emitToUser(callerUser._id, 'call:busy', {
      callId: String(existingCallerCall._id),
      call: existingSerialized,
      busy: true,
      code: 'USER_BUSY',
      message: 'You already have an active or ringing call.',
    });
    throw new AppError('You already have an active or ringing call.', 409, {
      code: 'CALLER_BUSY',
      busy: true,
      callId: String(existingCallerCall._id),
      activeCallId: String(existingCallerCall._id),
      call: existingSerialized,
    });
  }

  // Check if callee is currently busy on another call
  const existingCalleeCall = await findActiveCallForBusyCheck(context.calleeUser._id);

  if (existingCalleeCall) {
    const busyCall = await CallLog.create({
      caller: callerUser._id,
      callee: context.calleeUser._id,
      participants: [callerUser._id, context.calleeUser._id],
      conversation: context.conversation?._id || null,
      thought: context.thoughtId,
      thoughtIdRaw: context.thoughtIdRaw,
      callerName: callerUser.name || '',
      callerAvatar: callerUser.avatar || '',
      calleeName: context.calleeUser.name || '',
      calleeAvatar: context.calleeUser.avatar || '',
      participantName: String(participantName || context.calleeUser.name || '').trim(),
      participantAvatar: String(participantAvatar || context.calleeUser.avatar || '')
        .trim()
        .slice(0, 1000000),
      callType: normalizedType,
      status: 'busy',
      startedAt: new Date(),
      endedAt: new Date(),
      endReason: 'busy',
      durationSeconds: 0,
    });

    emitToUser(callerUser._id, 'call:busy', {
      callId: String(busyCall._id),
      call: busyCall.toJSON(),
      busy: true,
      code: 'USER_BUSY',
      message: `${context.calleeUser.name} is currently on another call.`,
    });

    await Promise.all([
      recordCallMessageInConversation(busyCall),
      createMissedCallNotification(busyCall),
    ]);

    return {
      busy: true,
      calleeOnline: isUserOnline(context.calleeUser._id),
      ringTimeoutMs: getCallTimingConfig().ringTimeoutMs,
      call: busyCall,
    };
  }

  const { ringTimeoutMs } = getCallTimingConfig();
  const initialVideoEnabled = normalizedType === 'video';

  const call = await CallLog.create({
    caller: callerUser._id,
    callee: context.calleeUser._id,
    participants: [callerUser._id, context.calleeUser._id],
    conversation: context.conversation?._id || null,
    thought: context.thoughtId,
    thoughtIdRaw: context.thoughtIdRaw,
    callerName: callerUser.name || '',
    callerAvatar: callerUser.avatar || '',
    calleeName: context.calleeUser.name || '',
    calleeAvatar: context.calleeUser.avatar || '',
    participantName: String(participantName || context.calleeUser.name || '').trim(),
    participantAvatar: String(participantAvatar || context.calleeUser.avatar || '')
      .trim()
      .slice(0, 1000000),
    callType: normalizedType,
    status: 'ringing',
    startedAt: new Date(),
    callerMedia: { audioEnabled: true, videoEnabled: initialVideoEnabled },
    calleeMedia: { audioEnabled: true, videoEnabled: initialVideoEnabled },
  });

  callSessions.set(String(call._id), {
    callId: String(call._id), callerId: String(callerUser._id),
    calleeId: String(context.calleeUser._id), callType: normalizedType,
    status: 'ringing', createdAt: new Date(), timers: { ring: null, disconnect: null },
  });

  if (offer) {
    pendingOffers.set(String(call._id), {
      sdp: offer,
      fromUserId: String(callerUser._id),
    });
  }

  joinRoomForUserSockets(callerUser._id, callRoom(call._id));
  scheduleRingTimeout(call._id, ringTimeoutMs);

  const calleeOnline = isUserOnline(context.calleeUser._id);
  console.info('[CallTrace] call:initiate created', {
    callId: String(call._id),
    callerId: String(callerUser._id),
    calleeId: String(context.calleeUser._id),
    conversationId: call.conversation ? String(call.conversation) : null,
    callType: normalizedType,
    status: call.status,
    calleeOnline,
    ringTimeoutMs,
  });
  const incomingPayload = {
    callId: String(call._id),
    call: call.toJSON(),
    conversationId: call.conversation ? String(call.conversation) : null,
    thoughtId: call.thought ? String(call.thought) : call.thoughtIdRaw || null,
    callType: normalizedType,
    callerId: String(callerUser._id),
    calleeId: String(context.calleeUser._id),
    caller: toUserSummary(callerUser),
    callee: toUserSummary(context.calleeUser),
    offer: offer || null,
    ringTimeoutMs,
  };

  emitContractEvent(context.calleeUser._id, 'call:incoming', incomingPayload);
  if (!calleeOnline) {
    sendBackgroundCallPush({
      user: context.calleeUser,
      callId: call._id,
      conversationId: incomingPayload.conversationId,
      thoughtId: incomingPayload.thoughtId,
      caller: callerUser,
      callType: normalizedType,
    });
    emitToUser(callerUser._id, 'call:unavailable', {
      callId: String(call._id),
      callerId: String(callerUser._id),
      calleeId: String(context.calleeUser._id),
      conversationId: incomingPayload.conversationId,
      thoughtId: incomingPayload.thoughtId,
      callType: normalizedType,
      calleeOnline: false,
      delivered: false,
      reason: 'callee_offline',
      message: 'Recipient is currently offline; background push notification dispatched.',
    });
  }

  if (calleeOnline) {
    emitContractEvent(callerUser._id, 'call:ringing', {
      callId: String(call._id),
      callerId: String(callerUser._id),
      calleeId: String(context.calleeUser._id),
      conversationId: incomingPayload.conversationId,
      thoughtId: incomingPayload.thoughtId,
      callType: normalizedType,
      call: call.toJSON(),
      calleeOnline: true,
      delivered: true,
    });
  }

  return {
    busy: false,
    calleeOnline,
    delivered: calleeOnline,
    unavailable: !calleeOnline,
    callerId: String(callerUser._id),
    calleeId: String(context.calleeUser._id),
    conversationId: incomingPayload.conversationId,
    thoughtId: incomingPayload.thoughtId,
    callType: normalizedType,
    ringTimeoutMs,
    call,
  };
};

const acceptCallSession = async ({ callId, user, socketId = null }) => {
  const cleanCallId = String(callId || '').trim();
  if (!OBJECT_ID_HEX_REGEX.test(cleanCallId)) {
    throw new AppError('Invalid call ID format.', 400);
  }

  // Synchronously cancel any pending ring timeout before awaiting MongoDB if this
  // session belongs to the accepting callee/admin so it cannot fire mid-accept.
  const preSession = callSessions.get(cleanCallId);
  let clearedRingTimer = false;
  if (
    preSession &&
    (idsEqual(preSession.calleeId, user._id) || user.role === 'admin')
  ) {
    clearedRingTimer = clearRingTimer(cleanCallId) || clearedRingTimer;
    preSession.status = 'accepted';
  }

  const now = new Date();
  const updated = await CallLog.findOneAndUpdate(
    { _id: cleanCallId, callee: user._id, status: 'ringing' },
    {
      $set: {
        status: 'accepted',
        acceptedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    const existing = await CallLog.findById(cleanCallId);
    if (!existing) {
      throw new AppError('Call session not found.', 404);
    }
    if (!idsEqual(existing.callee, user._id) && user.role !== 'admin') {
      throw new AppError('Only the recipient can accept this incoming call.', 403);
    }
    if (ACCEPTED_OR_ACTIVE_CALL_STATUSES.has(existing.status)) {
      clearedRingTimer = clearRingTimer(existing._id) || clearedRingTimer;
      const existingSession = callSessions.get(String(existing._id));
      if (existingSession) existingSession.status = existing.status;
      clearDisconnectTimer(existing.caller);
      clearDisconnectTimer(existing.callee);
      joinRoomForUserSockets(user._id, callRoom(existing._id));
      if (existing.caller) joinRoomForUserSockets(existing.caller, callRoom(existing._id));

      if (!existing.acceptedAt) {
        existing.acceptedAt = now;
        await CallLog.updateOne(
          { _id: existing._id, acceptedAt: null },
          { $set: { acceptedAt: now } }
        ).catch(() => {});
      }

      const callerId = existing.caller ? extractIdString(existing.caller) : null;
      const calleeId = existing.callee ? extractIdString(existing.callee) : null;

      console.info('[CallTrace] call:accept idempotent', {
        callId: String(existing._id),
        callerId,
        calleeId,
        acceptedBy: extractIdString(user._id),
        status: existing.status,
        clearedRingTimer,
      });

      return { callId: String(existing._id), call: existing, alreadyActive: true };
    }
    throw new AppError(`Call can no longer be accepted (status: ${existing.status}).`, 409, {
      code: 'CALL_NOT_RINGING',
      status: existing.status,
      callId: String(existing._id),
    });
  }

  const pendingOffer = pendingOffers.get(String(updated._id)) || null;
  clearedRingTimer = clearRingTimer(updated._id) || clearedRingTimer;
  const acceptedSession = callSessions.get(String(updated._id));
  if (acceptedSession) acceptedSession.status = updated.status || 'accepted';
  clearDisconnectTimer(updated.caller);
  clearDisconnectTimer(updated.callee);

  joinRoomForUserSockets(user._id, callRoom(updated._id));
  if (updated.caller) joinRoomForUserSockets(updated.caller, callRoom(updated._id));

  if (socketId) {
    emitToUser(
      user._id,
      'call:answered-elsewhere',
      { callId: String(updated._id) },
      { exceptSocketId: socketId }
    );
    emitToUser(
      user._id,
      'call-dismissed',
      { callId: String(updated._id), reason: 'answered-elsewhere' },
      { exceptSocketId: socketId }
    );
  }

  const callerId = updated.caller ? extractIdString(updated.caller) : null;
  const calleeId = updated.callee ? extractIdString(updated.callee) : null;
  const acceptedPayload = {
    callId: String(updated._id),
    call: typeof updated.toJSON === 'function' ? updated.toJSON() : updated,
    conversationId: updated.conversation ? extractIdString(updated.conversation) : null,
    callerId,
    calleeId,
    callType: updated.callType,
    status: updated.status,
    acceptedAt: now.toISOString(),
    acceptedBy: toUserSummary(user),
  };

  console.info('[CallTrace] call:accept transitioned', {
    callId: String(updated._id),
    callerId,
    calleeId,
    acceptedBy: extractIdString(user._id),
    status: updated.status,
    clearedRingTimer,
  });

  if (callerId) emitContractEvent(callerId, 'call:accepted', acceptedPayload);
  if (calleeId) emitContractEvent(calleeId, 'call:accepted', acceptedPayload);

  return { callId: String(updated._id), call: updated, alreadyActive: false, pendingOffer };
};

const rejectCallSession = async ({ callId, user, reason = 'callee_rejected' }) => {
  const cleanCallId = String(callId || '').trim();
  if (!OBJECT_ID_HEX_REGEX.test(cleanCallId)) {
    throw new AppError('Invalid call ID format.', 400);
  }

  const preSession = callSessions.get(cleanCallId);
  if (
    preSession &&
    (idsEqual(preSession.calleeId, user._id) || user.role === 'admin')
  ) {
    clearRingTimer(cleanCallId);
  }

  const cleanReason = String(reason || 'callee_rejected').trim().slice(0, 80);
  const now = new Date();
  const updated = await CallLog.findOneAndUpdate(
    { _id: cleanCallId, callee: user._id, status: 'ringing' },
    {
      $set: {
        status: 'rejected',
        endedAt: now,
        endedBy: user._id,
        endReason: cleanReason,
        durationSeconds: 0,
      },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    const existing = await CallLog.findById(cleanCallId);
    if (!existing) {
      throw new AppError('Call session not found.', 404);
    }
    if (!idsEqual(existing.callee, user._id) && user.role !== 'admin') {
      throw new AppError('Only the recipient can decline this incoming call.', 403);
    }
    if (TERMINAL_CALL_STATUSES.has(existing.status)) {
      clearRingTimer(existing._id);
      return { callId: String(existing._id), call: existing, alreadyEnded: true };
    }
    throw new AppError(`Cannot decline call in status '${existing.status}'.`, 409);
  }

  clearRingTimer(updated._id);
  callSessions.delete(String(updated._id));
  clearDisconnectTimer(updated.caller);
  clearDisconnectTimer(updated.callee);
  cleanupCallRooms(updated);

  const rejectedBy = toUserSummary(user);
  emitCallLifecycleEvent(updated, 'call:rejected', {
    rejectedBy,
    reason: cleanReason,
  });
  emitCallLifecycleEvent(updated, 'call:ended', {
    endedBy: rejectedBy,
    reason: cleanReason,
    endReason: cleanReason,
  });

  await recordCallMessageInConversation(updated);

  return { callId: String(updated._id), call: updated, alreadyEnded: false };
};

const endCallSession = async ({
  callId,
  user,
  durationSeconds = undefined,
  reason = undefined,
}) => {
  if (!OBJECT_ID_HEX_REGEX.test(String(callId || ''))) {
    throw new AppError('Invalid call ID format.', 400);
  }

  const isAdmin = user?.role === 'admin';
  const findQuery = isAdmin
    ? { _id: callId }
    : {
        _id: callId,
        $or: [{ caller: user._id }, { callee: user._id }, { participants: user._id }],
      };

  const call = await CallLog.findOne(findQuery);
  if (!call) {
    throw new AppError('Call log not found.', 404);
  }

  if (TERMINAL_CALL_STATUSES.has(call.status)) {
    clearRingTimer(call._id);
    callSessions.delete(String(call._id));
    return {
      callId: String(call._id),
      call,
      alreadyEnded: true,
      durationSeconds: call.durationSeconds || 0,
      reason: call.endReason || '',
    };
  }

  const now = new Date();
  const wasRinging = call.status === 'ringing';
  const isCallee = idsEqual(call.callee, user?._id);

  if (wasRinging) {
    call.status = isCallee ? 'rejected' : 'cancelled';
    call.endedAt = now;
    call.endedBy = user._id;
    call.endReason = String(
      reason || (isCallee ? 'callee_rejected' : 'caller_cancelled')
    )
      .trim()
      .slice(0, 80);
    call.durationSeconds = 0;
  } else {
    const startRef = call.acceptedAt || call.startedAt || now;
    const elapsed = Math.max(
      0,
      Math.round((now.getTime() - new Date(startRef).getTime()) / 1000)
    );

    const hasExplicitDuration =
      durationSeconds !== undefined &&
      durationSeconds !== null &&
      String(durationSeconds).trim() !== '' &&
      Number.isFinite(Number(durationSeconds));

    call.status = 'ended';
    call.endedAt = now;
    call.endedBy = user._id;
    call.endReason = String(reason || 'completed').trim().slice(0, 80);
    call.durationSeconds = hasExplicitDuration
      ? Math.max(0, Number(durationSeconds))
      : elapsed;
  }

  await call.save();

  clearRingTimer(call._id);
  callSessions.delete(String(call._id));
  if (call.caller) clearDisconnectTimer(call.caller);
  if (call.callee) clearDisconnectTimer(call.callee);
  cleanupCallRooms(call);

  const actorSummary = toUserSummary(user);
  if (call.status === 'rejected') {
    emitCallLifecycleEvent(call, 'call:rejected', {
      rejectedBy: actorSummary,
      reason: call.endReason,
    });
  }
  emitCallLifecycleEvent(call, 'call:ended', {
    endedBy: actorSummary,
    reason: call.endReason,
    endReason: call.endReason,
  });

  if (call.conversation) {
    await recordCallMessageInConversation(call);
  }
  if (call.status === 'cancelled' && call.callee) {
    await createMissedCallNotification(call);
  }

  return {
    callId: String(call._id),
    call,
    alreadyEnded: false,
    durationSeconds: call.durationSeconds,
    reason: call.endReason,
  };
};

const updateCallMediaState = async ({
  callId,
  userId,
  audioEnabled,
  videoEnabled,
}) => {
  if (!OBJECT_ID_HEX_REGEX.test(String(callId || ''))) {
    throw new AppError('Invalid call ID format.', 400);
  }

  const call = await CallLog.findById(callId);
  if (!call) {
    throw new AppError('Call session not found.', 404);
  }

  const isCaller = idsEqual(call.caller, userId);
  const isCallee = idsEqual(call.callee, userId);
  if (!isCaller && !isCallee) {
    throw new AppError('Not authorized for this call.', 403);
  }

  const targetField = isCaller ? 'callerMedia' : 'calleeMedia';
  const current = call[targetField] || { audioEnabled: true, videoEnabled: true };
  const nextState = {
    audioEnabled:
      typeof audioEnabled === 'boolean' ? audioEnabled : Boolean(current.audioEnabled),
    videoEnabled:
      typeof videoEnabled === 'boolean' ? videoEnabled : Boolean(current.videoEnabled),
  };

  call[targetField] = nextState;
  await call.save();

  const peerId = getPeerUserId(call, userId);
  if (peerId) {
    emitToUser(peerId, 'call:media-state', {
      callId: String(call._id),
      callerId: extractIdString(call.caller || call.callerId) || null,
      calleeId: extractIdString(call.callee || call.calleeId) || null,
      conversationId: call.conversation ? extractIdString(call.conversation) : null,
      thoughtId: call.thought ? extractIdString(call.thought) : call.thoughtIdRaw || null,
      callType: call.callType || 'video',
      userId: String(userId),
      ...nextState,
    });
  }

  return { callId: String(call._id), call, mediaState: nextState };
};

const SIGNAL_EVENT_BY_TYPE = {
  offer: 'call:offer',
  renegotiate: 'call:offer',
  answer: 'call:answer',
  candidate: 'call:ice-candidate',
};

const SIGNAL_TYPE_BY_EVENT = {
  'call:offer': 'offer',
  'call:answer': 'answer',
  'call:ice-candidate': 'candidate',
};

const relayWebRTCSignal = async ({
  callId,
  fromUser,
  eventName,
  payload = {},
}) => {
  if (!OBJECT_ID_HEX_REGEX.test(String(callId || ''))) {
    throw new AppError('Invalid call ID format.', 400);
  }

  const call = await CallLog.findById(callId);
  if (!call) {
    throw new AppError('Call session not found.', 404);
  }

  if (!isCallParticipant(call, fromUser)) {
    throw new AppError('You are not a participant in this call.', 403);
  }

  if (!ACTIVE_CALL_STATUSES.includes(call.status)) {
    throw new AppError(`Call is no longer active (status: ${call.status}).`, 409, {
      code: 'CALL_ENDED',
    });
  }

  if (
    (eventName === 'call:offer' || eventName === 'call:signal') &&
    (payload.iceRestart || payload.type === 'renegotiate')
  ) {
    void CallLog.updateOne({ _id: call._id }, { $inc: { iceRestartCount: 1 } }).catch(() => {});
  }

  if (
    call.status === 'ringing' &&
    (eventName === 'call:offer' || (eventName === 'call:signal' && payload.type === 'offer'))
  ) {
    const offerSdp = payload.sdp || payload.offer || null;
    if (offerSdp) {
      pendingOffers.set(String(call._id), {
        sdp: offerSdp,
        fromUserId: extractIdString(fromUser._id),
      });
    }
  }

  if (
    (eventName === 'call:answer' || (eventName === 'call:signal' && payload.type === 'answer')) &&
    !call.connectedAt
  ) {
    const connectedNow = new Date();
    call.connectedAt = connectedNow;
    void CallLog.updateOne(
      { _id: call._id, connectedAt: null },
      { $set: { connectedAt: connectedNow } }
    ).catch(() => {});
  }

  if (eventName === 'call:upgrade-response' && payload.accepted === true) {
    const nextType = payload.targetType === 'audio' ? 'audio' : 'video';
    if (call.callType !== nextType) {
      call.callType = nextType;
      await call.save().catch(() => {});
    }
  }

  const callerId = extractIdString(call.caller || call.callerId) || null;
  const calleeId = extractIdString(call.callee || call.calleeId) || null;
  const conversationId = call.conversation ? extractIdString(call.conversation) : null;
  const thoughtId = call.thought ? extractIdString(call.thought) : call.thoughtIdRaw || null;
  const callType = call.callType || 'video';
  const peerId = getPeerUserId(call, fromUser._id);
  const peerOnline = peerId ? isUserOnline(peerId) : false;

  if (peerId) {
    const signalEnvelope = {
      ...payload,
      callId: String(call._id),
      callerId,
      calleeId,
      conversationId,
      thoughtId,
      callType,
      fromUserId: extractIdString(fromUser._id),
      fromName: fromUser.name || '',
    };

    emitContractEvent(peerId, eventName, signalEnvelope);

    if (eventName === 'call:signal') {
      const bridgedEvent = SIGNAL_EVENT_BY_TYPE[payload.type];
      if (bridgedEvent) {
        emitContractEvent(peerId, bridgedEvent, signalEnvelope);
      }
    } else if (SIGNAL_TYPE_BY_EVENT[eventName]) {
      const bridgedType =
        eventName === 'call:offer' && payload.isRenegotiation
          ? 'renegotiate'
          : SIGNAL_TYPE_BY_EVENT[eventName];
      emitToUser(peerId, 'call:signal', {
        ...signalEnvelope,
        type: bridgedType,
      });
    }

    if (
      !peerOnline &&
      ['call:signal', 'call:offer', 'call:answer'].includes(eventName)
    ) {
      emitToUser(fromUser._id, 'call:unavailable', {
        callId: String(call._id),
        callerId,
        calleeId,
        conversationId,
        thoughtId,
        callType,
        peerId: String(peerId),
        delivered: false,
        reason: 'peer_offline',
      });
    }
  }

  return {
    callId: String(call._id),
    callerId,
    calleeId,
    conversationId,
    thoughtId,
    callType,
    call,
    peerId: peerId ? String(peerId) : null,
    delivered: peerOnline,
    unavailable: !peerOnline,
  };
};

const markCallConnected = async ({ callId, user }) => {
  if (!OBJECT_ID_HEX_REGEX.test(String(callId || ''))) {
    throw new AppError('Invalid call ID format.', 400);
  }
  const call = await CallLog.findById(callId);
  if (!call) {
    throw new AppError('Call session not found.', 404);
  }
  if (!isCallParticipant(call, user)) {
    throw new AppError('You are not a participant in this call.', 403);
  }
  if (TERMINAL_CALL_STATUSES.has(call.status)) {
    return { callId: String(call._id), status: call.status, alreadyEnded: true };
  }

  const now = new Date();
  const nextStatus = ['accepted', 'connecting'].includes(call.status) ? 'connected' : call.status;
  if (!call.connectedAt || call.status !== nextStatus) {
    call.connectedAt = call.connectedAt || now;
    call.status = nextStatus;
    await CallLog.updateOne(
      { _id: call._id, status: { $in: ACTIVE_CALL_STATUSES } },
      {
        $set: {
          status: nextStatus,
          ...(call.connectedAt ? { connectedAt: call.connectedAt } : { connectedAt: now }),
        },
      }
    ).catch(() => {});
  }
  const session = callSessions.get(String(call._id));
  if (session) session.status = nextStatus;
  return { callId: String(call._id), status: nextStatus, connectedAt: call.connectedAt };
};

const getActiveCallForUser = async (userId) => {
  await expireStaleCalls();

  const call = await CallLog.findOne({
    status: { $in: ACTIVE_CALL_STATUSES },
    $or: [{ caller: userId }, { callee: userId }],
  }).sort({ startedAt: -1 });

  if (!call) {
    return { activeCall: null, incomingCall: null, outgoingCall: null };
  }

  const pendingOffer = pendingOffers.get(String(call._id))?.sdp || null;
  const serialized = call.toJSON();
  const isIncoming = call.status === 'ringing' && idsEqual(call.callee, userId);
  const isOutgoing = call.status === 'ringing' && idsEqual(call.caller, userId);

  return {
    activeCall: serialized,
    incomingCall: isIncoming ? { ...serialized, offer: pendingOffer } : null,
    outgoingCall: isOutgoing ? serialized : null,
  };
};

const handleUserDisconnected = async (user) => {
  const userId = String(user?._id || '');
  if (!userId) return;

  const { disconnectGraceMs } = getCallTimingConfig();
  clearDisconnectTimer(userId);

  const openCall = await CallLog.findOne({
    status: { $in: ACTIVE_CALL_STATUSES },
    $or: [{ caller: user._id }, { callee: user._id }],
  });
  if (!openCall || isUserOnline(userId)) return;

  const timer = setTimeout(async () => {
    disconnectTimers.delete(userId);
    if (isUserOnline(userId)) return;

    try {
      const currentCall = await CallLog.findById(openCall._id);
      if (!currentCall || TERMINAL_CALL_STATUSES.has(currentCall.status)) return;

      // If callee was simply offline while ringing, let the normal ring timeout expire as missed
      if (currentCall.status === 'ringing' && idsEqual(currentCall.callee, userId)) {
        return;
      }

      await endCallSession({
        callId: currentCall._id,
        user,
        reason: currentCall.status === 'ringing' ? 'caller_disconnected' : 'disconnected',
      });
    } catch (err) {
      console.warn('[Disconnect Call Cleanup Error]', err.message);
    }
  }, disconnectGraceMs);

  if (typeof timer.unref === 'function') timer.unref();
  disconnectTimers.set(userId, timer);
};

const handleUserSocketConnected = async (socket) => {
  const user = socket?.data?.user;
  if (!user?._id) return;

  clearDisconnectTimer(user._id);

  const openCalls = await CallLog.find({
    status: { $in: ACTIVE_CALL_STATUSES },
    $or: [{ caller: user._id }, { callee: user._id }],
  }).sort({ startedAt: -1 });

  for (const call of openCalls) {
    socket.join(callRoom(call._id));

    if (call.status === 'ringing' && idsEqual(call.callee, user._id)) {
      const elapsedMs = Date.now() - new Date(call.startedAt).getTime();
      const { ringTimeoutMs } = getCallTimingConfig();
      const remainingMs = Math.max(1000, ringTimeoutMs - elapsedMs);
      const pendingOffer = pendingOffers.get(String(call._id))?.sdp || null;

      const incomingPayload = {
        callId: String(call._id),
        call: call.toJSON(),
        conversationId: call.conversation ? String(call.conversation) : null,
        thoughtId: call.thought ? String(call.thought) : call.thoughtIdRaw || null,
        callType: call.callType,
        caller: {
          _id: call.caller,
          name: call.callerName || '',
          avatar: call.callerAvatar || '',
        },
        callee: toUserSummary(user),
        offer: pendingOffer,
        ringTimeoutMs: remainingMs,
      };
      socket.emit('call:incoming', incomingPayload);
      socket.emit('incoming-call', incomingPayload);

      emitToUser(call.caller, 'call:ringing', {
        callId: String(call._id),
        call: call.toJSON(),
        calleeOnline: true,
      });
      emitToUser(call.caller, 'call-ringing', {
        callId: String(call._id),
        call: call.toJSON(),
        calleeOnline: true,
      });
    }

    // Rehydrate the caller's state after a socket reconnect. Without this,
    // the caller can remain on the ringing screen even though the callee
    // already accepted the call while the caller was reconnecting.
    if (ACCEPTED_OR_ACTIVE_CALL_STATUSES.has(call.status) && idsEqual(call.caller, user._id)) {
      const acceptedPayload = {
        callId: String(call._id),
        call: call.toJSON(),
        conversationId: call.conversation ? String(call.conversation) : null,
        callerId: call.caller ? extractIdString(call.caller) : null,
        calleeId: call.callee ? extractIdString(call.callee) : null,
        callType: call.callType,
        status: call.status,
        acceptedAt: call.acceptedAt || null,
        acceptedBy: {
          _id: call.callee,
          name: call.calleeName || '',
          avatar: call.calleeAvatar || '',
        },
      };
      socket.emit('call:accepted', acceptedPayload);
      socket.emit('call-accepted', acceptedPayload);
    }

    if (ACCEPTED_OR_ACTIVE_CALL_STATUSES.has(call.status) && idsEqual(call.callee, user._id)) {
      const connectedPayload = {
        callId: String(call._id),
        call: call.toJSON(),
        callerId: call.caller ? extractIdString(call.caller) : null,
        calleeId: call.callee ? extractIdString(call.callee) : null,
        conversationId: call.conversation ? String(call.conversation) : null,
        callType: call.callType,
        status: call.status,
      };
      socket.emit('call:connected', connectedPayload);
      socket.emit('call-connected', connectedPayload);
    }
  }
};

module.exports = {
  OBJECT_ID_HEX_REGEX,
  ACTIVE_CALL_STATUSES,
  ACCEPTED_OR_ACTIVE_CALL_STATUSES,
  TERMINAL_CALL_STATUSES,
  extractIdString,
  idsEqual,
  toUserSummary,
  isCallParticipant,
  getPeerUserId,
  formatDurationText,
  buildCallChatSummaryText,
  clearAllCallTimers,
  resolveConversationAndCallee,
  expireStaleCalls,
  initiateCallSession,
  acceptCallSession,
  rejectCallSession,
  endCallSession,
  markCallConnected,
  updateCallMediaState,
  relayWebRTCSignal,
  getActiveCallForUser,
  handleRingTimeout,
  handleUserDisconnected,
  handleUserSocketConnected,
  callSessions,
};
