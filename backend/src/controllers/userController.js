const User = require('../models/User');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { isExpoToken } = require('../services/pushService');

const resolveTokenAndMetadata = (req) => {
  const token = String(
    req.body?.token || req.body?.pushToken || req.body?.fcmToken || req.query?.token || ''
  ).trim();
  const rawPlatform = String(req.body?.platform || 'unknown').trim().toLowerCase();
  const platform = ['ios', 'android', 'web', 'expo', 'unknown'].includes(rawPlatform)
    ? rawPlatform
    : 'unknown';

  const rawProvider = String(req.body?.provider || '').trim().toLowerCase();
  const provider = ['expo', 'fcm'].includes(rawProvider)
    ? rawProvider
    : isExpoToken(token)
      ? 'expo'
      : platform === 'android' || platform === 'ios' || platform === 'web'
        ? 'fcm'
        : 'unknown';

  return { token, platform, provider };
};

const registerPushToken = async (req, res, next) => {
  try {
    const { token, platform, provider } = resolveTokenAndMetadata(req);
    if (!token || token.length > 4096) {
      return next(new AppError('A valid push notification token is required.', 400));
    }

    const userId = req.user.id || req.user._id;
    await User.updateOne({ _id: userId }, { $pull: { pushTokens: { token } } });

    const pushUpdate = {
      $push: {
        pushTokens: {
          $each: [{ token, platform, provider, updatedAt: new Date() }],
          $slice: -20,
        },
      },
    };
    if (provider !== 'expo') {
      pushUpdate.$addToSet = { fcmTokens: token };
    }

    await User.findByIdAndUpdate(userId, pushUpdate);

    return sendResponse(res, 200, 'Push token registered.', {
      registered: true,
      token,
      platform,
      provider,
    });
  } catch (err) {
    return next(err);
  }
};

const removePushToken = async (req, res, next) => {
  try {
    const token = String(
      req.body?.token || req.body?.pushToken || req.body?.fcmToken || req.query?.token || ''
    ).trim();
    const removeAll = req.body?.all === true;
    const userId = req.user.id || req.user._id;

    if (!token && !removeAll) {
      return next(new AppError('Push token is required.', 400));
    }

    const updateOp = removeAll
      ? { $set: { pushTokens: [], fcmTokens: [] } }
      : { $pull: { pushTokens: { token }, fcmTokens: token } };

    await User.findByIdAndUpdate(userId, updateOp);

    return sendResponse(res, 200, 'Push token removed.', {
      removed: true,
      ...(token ? { token } : { all: true }),
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  registerPushToken,
  removePushToken,
};
