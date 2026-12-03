const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  getNotifications: notImplementedHandler('Notifications list'),
  markNotificationRead: notImplementedHandler('Mark notification read'),
  markAllNotificationsRead: notImplementedHandler('Mark all notifications read'),
};
