const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const {
  sanitizeAttachments,
  sanitizeReplyTo,
  sanitizeForwardedFrom,
} = require('../utils/sanitize');
const { emitToConversation, emitToUser } = require('../realtime/ioRegistry');
const { dispatchPushNotification } = require('../services/pushService');

const execLeanQuery = (query) => (query && typeof query.lean === 'function' ? query.lean() : query);

const getUserIdStr = (user) => String(user?.id || user?._id || '');

const getConversationIdParam = (req) => req.params?.conversationId || req.params?.id;

const emitConversationEvent = (conversation, eventName, payload) => {
  if (!conversation?._id) return;
  emitToConversation(conversation._id, eventName, payload);
  if (conversation.client) emitToUser(conversation.client, eventName, payload);
  if (conversation.consultant) emitToUser(conversation.consultant, eventName, payload);
};

const isConversationParticipant = (conversation, user) => {
  if (!conversation || !user) return false;
  if (user.role === 'admin') return true;
  const uid = getUserIdStr(user);
  if (!uid) return false;
  return (
    (conversation.client && String(conversation.client) === uid) ||
    (conversation.consultant && String(conversation.consultant) === uid)
  );
};

const serializeReactions = (reactions) => {
  if (!reactions) return {};
  const entries =
    reactions instanceof Map ? Array.from(reactions.entries()) : Object.entries(reactions);
  const plain = {};
  for (const [emoji, users] of entries) {
    if (!emoji) continue;
    plain[String(emoji)] = Array.isArray(users) ? users.map(String) : [];
  }
  return plain;
};

const serializeMessageForUser = (msg, userId) => {
  const plain = typeof msg?.toJSON === 'function' ? msg.toJSON() : { ...msg };
  const uid = userId ? String(userId) : '';
  const starredBy = Array.isArray(plain.starredBy) ? plain.starredBy.map(String) : [];

  return {
    ...plain,
    replyTo: plain.replyTo ?? null,
    forwardedFrom: plain.forwardedFrom ?? null,
    starredBy,
    isStarred: uid ? starredBy.includes(uid) : false,
    reactions: serializeReactions(msg?.reactions ?? plain.reactions),
    hiddenFor: Array.isArray(plain.hiddenFor) ? plain.hiddenFor.map(String) : [],
  };
};

const serializeConversationForUser = (conv, userId) => {
  if (!conv) return conv;
  const plain = typeof conv.toJSON === 'function' ? conv.toJSON() : { ...conv };
  delete plain.__v;
  const uid = userId ? String(userId) : '';
  const rawMessages = Array.isArray(conv.messages) ? conv.messages : plain.messages || [];

  const visibleMessages = rawMessages
    .filter((msg) => {
      if (!uid) return true;
      const hiddenFor = Array.isArray(msg?.hiddenFor) ? msg.hiddenFor.map(String) : [];
      return !hiddenFor.includes(uid);
    })
    .map((msg) => serializeMessageForUser(msg, uid));

  return {
    ...plain,
    messages: visibleMessages,
  };
};

const serializeConversationForBroadcast = (conv) => serializeConversationForUser(conv, null);

const findMessageSubdoc = (conversation, messageId) => {
  if (!conversation?.messages) return null;
  if (typeof conversation.messages.id === 'function') {
    return conversation.messages.id(messageId);
  }
  return (
    conversation.messages.find((msg) => String(msg?._id || msg?.id) === String(messageId)) || null
  );
};

const findAuthorizedConversation = async (
  conversationId,
  user,
  next,
  permissionMessage = 'You do not have permission to modify this conversation.',
  { populateThought = false, lean = false } = {}
) => {
  let query = Conversation.findById(conversationId);
  if (lean && typeof query?.select === 'function') {
    query = query.select('-__v');
  }
  if (populateThought && typeof query?.populate === 'function') {
    query = query.populate('thought', 'title category status urgency');
  }
  const conversation = await (lean ? execLeanQuery(query) : query);
  if (!conversation) {
    next(new AppError('Conversation not found.', 404));
    return null;
  }

  if (!isConversationParticipant(conversation, user)) {
    next(new AppError(permissionMessage, 403));
    return null;
  }

  return conversation;
};

const notifyMessageRecipients = (conversation, sender, newMessage, savedMsg = null) => {
  const thoughtId = conversation.thought?._id || conversation.thought || null;
  const preview = newMessage.text ? newMessage.text.slice(0, 80) : 'Sent an attachment';
  const targets = [];

  if (conversation.client && !conversation.client.equals(sender._id)) {
    targets.push({ recipient: conversation.client, recipientRole: 'client' });
  }
  if (conversation.consultant && !conversation.consultant.equals(sender._id)) {
    targets.push({ recipient: conversation.consultant, recipientRole: 'consultant' });
  }

  targets.forEach(({ recipient, recipientRole }) => {
    Notification.create({
      recipient,
      recipientRole,
      title: `New Message from ${sender.name}`,
      message: preview,
      type: 'new_message',
      thought: thoughtId,
      conversation: conversation._id,
    }).catch((err) => console.warn('[Notification Error]', err.message));

    void dispatchPushNotification({
      userId: recipient,
      title: `New Message from ${sender.name || 'Someone'}`,
      body: preview,
      priority: 'high',
      channelId: 'messages',
      onlyWhenOffline: true,
      data: {
        type: 'message:new',
        conversationId: String(conversation._id),
        thoughtId: thoughtId ? String(thoughtId) : null,
        messageId: savedMsg?._id ? String(savedMsg._id) : null,
        senderId: String(sender._id),
      },
    }).catch(() => {});
  });
};

const getConversations = async (req, res, next) => {
  try {
    const query =
      req.user.role === 'admin'
        ? {}
        : { $or: [{ client: req.user._id }, { consultant: req.user._id }] };

    const findQuery = Conversation.find(query);
    const selectedQuery =
      typeof findQuery.select === 'function' ? findQuery.select('-__v') : findQuery;
    const populatedQuery = selectedQuery
      .sort({ updatedAt: -1 })
      .populate('thought', 'title category status urgency');

    const conversations = await execLeanQuery(populatedQuery);

    const userId = getUserIdStr(req.user);
    const serializedConversations = conversations.map((conv) =>
      serializeConversationForUser(conv, userId)
    );

    return sendResponse(res, 200, 'Conversations fetched successfully.', {
      conversations: serializedConversations,
    });
  } catch (err) {
    return next(err);
  }
};

const getConversationById = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next,
      'You do not have permission to view this conversation.',
      { populateThought: true, lean: true }
    );
    if (!conversation) return undefined;

    return sendResponse(res, 200, 'Conversation fetched successfully.', {
      conversation: serializeConversationForUser(conversation, getUserIdStr(req.user)),
    });
  } catch (err) {
    return next(err);
  }
};

const sendMessage = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next,
      'You do not have permission to post in this conversation.'
    );
    if (!conversation) return undefined;

    const replyTo = sanitizeReplyTo(req.body.replyTo);
    const forwardedFrom = sanitizeForwardedFrom(req.body.forwardedFrom);

    const newMessage = {
      sender: req.user._id,
      senderName: req.user.name,
      senderAvatar: req.user.avatar || '',
      senderRole: req.user.role === 'user' ? 'client' : req.user.role,
      text: (req.body.text || '').trim(),
      attachments: sanitizeAttachments(req.body.attachments),
      isRead: false,
      replyTo,
      forwardedFrom,
    };

    const updatedConversation = await Conversation.findByIdAndUpdate(
      conversation._id,
      { $push: { messages: newMessage } },
      { returnDocument: 'after', runValidators: true }
    ).populate('thought', 'title category status urgency');

    const savedMsg = updatedConversation.messages[updatedConversation.messages.length - 1];
    const userId = getUserIdStr(req.user);

    notifyMessageRecipients(updatedConversation, req.user, newMessage, savedMsg);

    const broadcastConversation = serializeConversationForBroadcast(updatedConversation);
    const broadcastMessage =
      broadcastConversation.messages[broadcastConversation.messages.length - 1] ||
      serializeMessageForUser(savedMsg, null);

    emitConversationEvent(updatedConversation, 'message:new', {
      conversationId: String(updatedConversation._id),
      message: broadcastMessage,
      conversation: broadcastConversation,
    });

    const responseConversation = serializeConversationForUser(updatedConversation, userId);
    const responseMessage =
      responseConversation.messages[responseConversation.messages.length - 1] ||
      serializeMessageForUser(savedMsg, userId);

    return sendResponse(res, 201, 'Message sent.', {
      message: responseMessage,
      conversation: responseConversation,
    });
  } catch (err) {
    return next(err);
  }
};

const markConversationRead = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next,
      'You do not have permission to update this conversation.'
    );
    if (!conversation) return undefined;

    const unreadCount = conversation.messages.filter(
      (msg) => msg.sender && !msg.sender.equals(req.user._id) && !msg.isRead
    ).length;

    let modifiedCount = 0;
    if (unreadCount > 0) {
      const updateResult = await Conversation.updateOne(
        { _id: conversation._id },
        { $set: { 'messages.$[m].isRead': true } },
        {
          arrayFilters: [
            {
              'm.sender': { $type: 'objectId', $ne: req.user._id },
              'm.isRead': false,
            },
          ],
        }
      );
      modifiedCount = updateResult?.modifiedCount ?? unreadCount;
      emitConversationEvent(conversation, 'conversation:read', {
        conversationId: String(conversation._id),
        readBy: getUserIdStr(req.user),
        updatedCount: modifiedCount,
      });
    }

    return sendResponse(res, 200, 'Conversation marked as read.', {
      updatedCount: modifiedCount,
    });
  } catch (err) {
    return next(err);
  }
};

const reactToMessage = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next
    );
    if (!conversation) return undefined;

    const msg = findMessageSubdoc(conversation, req.params.messageId);
    if (!msg) {
      return next(new AppError('Message not found.', 404));
    }

    const userId = getUserIdStr(req.user);
    const targetEmoji = String(req.body.emoji || '').trim();
    const currentReactions = serializeReactions(msg.reactions);
    const hadSameEmoji =
      Array.isArray(currentReactions[targetEmoji]) &&
      currentReactions[targetEmoji].includes(userId);

    const nextReactions = {};
    for (const [key, users] of Object.entries(currentReactions)) {
      const filtered = users.filter((id) => id !== userId);
      if (filtered.length > 0) {
        nextReactions[key] = filtered;
      }
    }

    if (!hadSameEmoji) {
      nextReactions[targetEmoji] = [...(nextReactions[targetEmoji] || []), userId];
    }

    if (msg.reactions instanceof Map) {
      msg.reactions.clear();
      for (const [key, users] of Object.entries(nextReactions)) {
        msg.reactions.set(key, users);
      }
    } else {
      msg.reactions = nextReactions;
    }

    if (typeof conversation.markModified === 'function') {
      conversation.markModified('messages');
    }
    await conversation.save();

    const messageId = String(msg._id || req.params.messageId);
    emitConversationEvent(conversation, 'message:reacted', {
      conversationId: String(conversation._id),
      messageId,
      reactions: nextReactions,
    });

    return sendResponse(res, 200, 'Message reaction updated.', {
      messageId,
      reactions: nextReactions,
    });
  } catch (err) {
    return next(err);
  }
};

const toggleStarMessage = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next
    );
    if (!conversation) return undefined;

    const msg = findMessageSubdoc(conversation, req.params.messageId);
    if (!msg) {
      return next(new AppError('Message not found.', 404));
    }

    const userId = getUserIdStr(req.user);
    const currentStarredBy = Array.isArray(msg.starredBy) ? msg.starredBy.map(String) : [];
    const alreadyStarred = currentStarredBy.includes(userId);
    msg.starredBy = alreadyStarred
      ? currentStarredBy.filter((id) => id !== userId)
      : [...currentStarredBy, userId];

    if (typeof conversation.markModified === 'function') {
      conversation.markModified('messages');
    }
    await conversation.save();

    const isStarred = !alreadyStarred;
    return sendResponse(res, 200, isStarred ? 'Message starred.' : 'Message unstarred.', {
      messageId: String(msg._id || req.params.messageId),
      isStarred,
    });
  } catch (err) {
    return next(err);
  }
};

const hideMessageForMe = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next
    );
    if (!conversation) return undefined;

    const msg = findMessageSubdoc(conversation, req.params.messageId);
    if (!msg) {
      return next(new AppError('Message not found.', 404));
    }

    const userId = getUserIdStr(req.user);
    const currentHiddenFor = Array.isArray(msg.hiddenFor) ? msg.hiddenFor.map(String) : [];
    if (!currentHiddenFor.includes(userId)) {
      msg.hiddenFor = [...currentHiddenFor, userId];
      if (typeof conversation.markModified === 'function') {
        conversation.markModified('messages');
      }
      await conversation.save();
    }

    return sendResponse(res, 200, 'Message hidden.', {
      messageId: String(msg._id || req.params.messageId),
      hidden: true,
    });
  } catch (err) {
    return next(err);
  }
};

const deleteMessage = async (req, res, next) => {
  try {
    const conversation = await findAuthorizedConversation(
      getConversationIdParam(req),
      req.user,
      next
    );
    if (!conversation) return undefined;

    const msg = findMessageSubdoc(conversation, req.params.messageId);
    if (!msg) {
      return next(new AppError('Message not found.', 404));
    }

    if (msg.isProblemPost) {
      return next(new AppError('Cannot delete the original thought post.', 400));
    }

    if (req.user.role !== 'admin' && (!msg.sender || !msg.sender.equals(req.user._id))) {
      return next(new AppError('You can only delete your own messages.', 403));
    }

    await Conversation.updateOne(
      { _id: conversation._id },
      { $pull: { messages: { _id: msg._id } } }
    );

    emitConversationEvent(conversation, 'message:deleted', {
      conversationId: String(conversation._id),
      messageId: String(req.params.messageId),
    });

    return sendResponse(res, 200, 'Message deleted.', {
      deletedMessageId: req.params.messageId,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getConversations,
  getConversationById,
  sendMessage,
  markConversationRead,
  reactToMessage,
  toggleStarMessage,
  hideMessageForMe,
  deleteMessage,
  serializeReactions,
  serializeMessageForUser,
  serializeConversationForUser,
};
