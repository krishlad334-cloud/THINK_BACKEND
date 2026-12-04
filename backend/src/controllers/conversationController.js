const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sanitizeAttachments } = require('../utils/sanitize');
const { emitToConversation, emitToUser } = require('../realtime/ioRegistry');

const emitConversationEvent = (conversation, eventName, payload) => {
  if (!conversation?._id) return;
  emitToConversation(conversation._id, eventName, payload);
  if (conversation.client) emitToUser(conversation.client, eventName, payload);
  if (conversation.consultant) emitToUser(conversation.consultant, eventName, payload);
};

const isConversationParticipant = (conversation, user) => {
  if (!conversation || !user) return false;
  if (user.role === 'admin') return true;
  return (
    (conversation.client && conversation.client.equals(user._id)) ||
    (conversation.consultant && conversation.consultant.equals(user._id))
  );
};

const notifyMessageRecipients = (conversation, sender, newMessage) => {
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
  });
};

const getConversations = async (req, res, next) => {
  try {
    const query =
      req.user.role === 'admin'
        ? {}
        : { $or: [{ client: req.user._id }, { consultant: req.user._id }] };

    const conversations = await Conversation.find(query)
      .sort({ updatedAt: -1 })
      .populate('thought', 'title category status urgency');

    return sendResponse(res, 200, 'Conversations fetched successfully.', {
      conversations,
    });
  } catch (err) {
    return next(err);
  }
};

const sendMessage = async (req, res, next) => {
  try {
    const conversation = await Conversation.findById(req.params.id);
    if (!conversation) {
      return next(new AppError('Conversation not found.', 404));
    }

    if (!isConversationParticipant(conversation, req.user)) {
      return next(new AppError('You do not have permission to post in this conversation.', 403));
    }

    const newMessage = {
      sender: req.user._id,
      senderName: req.user.name,
      senderAvatar: req.user.avatar || '',
      senderRole: req.user.role === 'user' ? 'client' : req.user.role,
      text: (req.body.text || '').trim(),
      attachments: sanitizeAttachments(req.body.attachments),
      isRead: false,
    };

    const updatedConversation = await Conversation.findByIdAndUpdate(
      conversation._id,
      { $push: { messages: newMessage } },
      { returnDocument: 'after', runValidators: true }
    ).populate('thought', 'title category status urgency');

    const savedMsg = updatedConversation.messages[updatedConversation.messages.length - 1];
    notifyMessageRecipients(updatedConversation, req.user, newMessage);
    emitConversationEvent(updatedConversation, 'message:new', {
      conversationId: String(updatedConversation._id),
      message: savedMsg,
      conversation: updatedConversation,
    });

    return sendResponse(res, 201, 'Message sent.', {
      message: savedMsg,
      conversation: updatedConversation,
    });
  } catch (err) {
    return next(err);
  }
};

const markConversationRead = async (req, res, next) => {
  try {
    const conversation = await Conversation.findById(req.params.id);
    if (!conversation) {
      return next(new AppError('Conversation not found.', 404));
    }

    if (!isConversationParticipant(conversation, req.user)) {
      return next(new AppError('You do not have permission to update this conversation.', 403));
    }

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
        readBy: String(req.user._id),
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

const deleteMessage = async (req, res, next) => {
  try {
    const conversation = await Conversation.findById(req.params.id);
    if (!conversation) {
      return next(new AppError('Conversation not found.', 404));
    }

    if (!isConversationParticipant(conversation, req.user)) {
      return next(new AppError('You do not have permission to modify this conversation.', 403));
    }

    const msg = conversation.messages.id(req.params.messageId);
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
  sendMessage,
  markConversationRead,
  deleteMessage,
};
