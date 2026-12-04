/**
 * Central Socket.IO registry and presence helper.
 * Controllers and services emit real-time events safely through this module
 * (no-op when Socket.IO is not attached, e.g. in isolated HTTP unit tests).
 */

let ioInstance = null;
const userSocketsMap = new Map(); // Map<userIdStr, Set<socketId>>

const userRoom = (userId) => `user:${String(userId)}`;
const conversationRoom = (conversationId) => `conversation:${String(conversationId)}`;
const callRoom = (callId) => `call:${String(callId)}`;

const setIO = (io) => {
  ioInstance = io || null;
  if (!ioInstance) {
    userSocketsMap.clear();
  }
};

const getIO = () => ioInstance;

const registerSocketConnection = (socket) => {
  const userId = String(socket?.data?.user?._id || '');
  if (!userId) return { isFirstConnection: false, connectionCount: 0 };

  let sockets = userSocketsMap.get(userId);
  if (!sockets) {
    sockets = new Set();
    userSocketsMap.set(userId, sockets);
  }
  const wasEmpty = sockets.size === 0;
  sockets.add(socket.id);

  return { isFirstConnection: wasEmpty, connectionCount: sockets.size };
};

const unregisterSocketConnection = (socket) => {
  const userId = String(socket?.data?.user?._id || '');
  if (!userId) return { isLastConnection: false, connectionCount: 0 };

  const sockets = userSocketsMap.get(userId);
  if (!sockets) return { isLastConnection: false, connectionCount: 0 };

  sockets.delete(socket.id);
  if (sockets.size === 0) {
    userSocketsMap.delete(userId);
    return { isLastConnection: true, connectionCount: 0 };
  }

  return { isLastConnection: false, connectionCount: sockets.size };
};

const isUserOnline = (userId) => {
  if (!userId) return false;
  const sockets = userSocketsMap.get(String(userId));
  return Boolean(sockets && sockets.size > 0);
};

const getOnlineUserIds = (userIds = []) =>
  userIds
    .map((id) => String(id || '').trim())
    .filter((id) => id && isUserOnline(id));

const emitToUser = (userId, event, payload, { exceptSocketId = null } = {}) => {
  if (!ioInstance || !userId) return;
  let target = ioInstance.to(userRoom(userId));
  if (exceptSocketId) {
    target = target.except(exceptSocketId);
  }
  target.emit(event, payload);
};

const emitToConversation = (conversationId, event, payload, { exceptSocketId = null } = {}) => {
  if (!ioInstance || !conversationId) return;
  let target = ioInstance.to(conversationRoom(conversationId));
  if (exceptSocketId) {
    target = target.except(exceptSocketId);
  }
  target.emit(event, payload);
};

const emitToCall = (callId, event, payload, { exceptSocketId = null } = {}) => {
  if (!ioInstance || !callId) return;
  let target = ioInstance.to(callRoom(callId));
  if (exceptSocketId) {
    target = target.except(exceptSocketId);
  }
  target.emit(event, payload);
};

const joinRoomForUserSockets = (userId, roomName) => {
  if (!ioInstance || !userId || !roomName) return;
  const socketIds = userSocketsMap.get(String(userId));
  if (!socketIds) return;

  socketIds.forEach((socketId) => {
    const socket = ioInstance.sockets.sockets.get(socketId);
    if (socket) socket.join(roomName);
  });
};

const leaveRoomForUserSockets = (userId, roomName) => {
  if (!ioInstance || !userId || !roomName) return;
  const socketIds = userSocketsMap.get(String(userId));
  if (!socketIds) return;

  socketIds.forEach((socketId) => {
    const socket = ioInstance.sockets.sockets.get(socketId);
    if (socket) socket.leave(roomName);
  });
};

const disconnectSocketsBySid = (sid, reason = 'session_revoked') => {
  if (!ioInstance || !sid) return;
  const targetSid = String(sid).trim();
  ioInstance.sockets.sockets.forEach((socket) => {
    if (socket.data?.sid === targetSid) {
      socket.emit('session:revoked', { reason });
      socket.disconnect(true);
    }
  });
};

const disconnectSocketsByUser = (userId, reason = 'password_reset') => {
  if (!ioInstance || !userId) return;
  const socketIds = userSocketsMap.get(String(userId));
  if (!socketIds) return;

  [...socketIds].forEach((socketId) => {
    const socket = ioInstance.sockets.sockets.get(socketId);
    if (socket) {
      socket.emit('session:revoked', { reason });
      socket.disconnect(true);
    }
  });
};

module.exports = {
  userRoom,
  conversationRoom,
  callRoom,
  setIO,
  getIO,
  registerSocketConnection,
  unregisterSocketConnection,
  isUserOnline,
  getOnlineUserIds,
  emitToUser,
  emitToConversation,
  emitToCall,
  joinRoomForUserSockets,
  leaveRoomForUserSockets,
  disconnectSocketsBySid,
  disconnectSocketsByUser,
};
