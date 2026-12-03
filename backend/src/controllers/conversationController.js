const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  getConversations: notImplementedHandler('Conversations list'),
  sendMessage: notImplementedHandler('Send message'),
  markConversationRead: notImplementedHandler('Mark conversation read'),
  deleteMessage: notImplementedHandler('Delete message'),
};
