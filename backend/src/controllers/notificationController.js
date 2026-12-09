const Notification = require('../models/Notification');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');

const execLeanQuery = (query) => (query && typeof query.lean === 'function' ? query.lean() : query);

const resolveMatchingRoles = (user) =>
  user.role === 'user' || user.role === 'client' ? ['user', 'client'] : [user.role];

const buildUserNotificationFilter = (user) => ({
  $or: [
    { recipient: user._id },
    { recipient: null, recipientRole: { $in: resolveMatchingRoles(user) } },
  ],
});

const serializeNotificationForUser = (doc, userId) => {
  const json = typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc };
  delete json.readBy;
  delete json.__v;

  if (!doc.recipient) {
    const hasRead =
      Boolean(doc.isRead) ||
      (Array.isArray(doc.readBy) &&
        doc.readBy.some((readerId) => String(readerId) === String(userId)));
    json.isRead = hasRead;
  }

  return json;
};

const getNotifications = async (req, res, next) => {
  try {
    const baseQuery = Notification.find(buildUserNotificationFilter(req.user));
    const selectedQuery = typeof baseQuery.select === 'function' ? baseQuery.select('-__v') : baseQuery;
    const limitedQuery = selectedQuery.sort({ createdAt: -1 }).limit(50);
    const docs = await execLeanQuery(limitedQuery);

    const notifications = docs.map((doc) => serializeNotificationForUser(doc, req.user._id));

    return sendResponse(res, 200, 'Notifications fetched successfully.', {
      notifications,
    });
  } catch (err) {
    return next(err);
  }
};

const markNotificationRead = async (req, res, next) => {
  try {
    const existing = await Notification.findOne({
      _id: req.params.id,
      ...buildUserNotificationFilter(req.user),
    });

    if (!existing) {
      return next(new AppError('Notification not found.', 404));
    }

    const updateOp = existing.recipient
      ? { $set: { isRead: true } }
      : { $addToSet: { readBy: req.user._id } };

    const updated = await Notification.findByIdAndUpdate(existing._id, updateOp, {
      returnDocument: 'after',
    });

    return sendResponse(res, 200, 'Notification marked as read.', {
      notification: serializeNotificationForUser(updated, req.user._id),
    });
  } catch (err) {
    return next(err);
  }
};

const markAllNotificationsRead = async (req, res, next) => {
  try {
    const matchingRoles = resolveMatchingRoles(req.user);

    const [personalResult, broadcastResult] = await Promise.all([
      Notification.updateMany(
        { recipient: req.user._id, isRead: false },
        { $set: { isRead: true } }
      ),
      Notification.updateMany(
        {
          recipient: null,
          recipientRole: { $in: matchingRoles },
          isRead: false,
          readBy: { $ne: req.user._id },
        },
        { $addToSet: { readBy: req.user._id } }
      ),
    ]);

    return sendResponse(res, 200, 'All notifications marked as read.', {
      modifiedCount: (personalResult.modifiedCount || 0) + (broadcastResult.modifiedCount || 0),
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
};
