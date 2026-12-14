const { body, query } = require('express-validator');
const { handleValidation } = require('./common');

const PLATFORMS = ['ios', 'android', 'web', 'expo', 'unknown'];
const PROVIDERS = ['expo', 'fcm', 'unknown'];

const registerPushTokenRules = [
  body()
    .custom((_value, { req }) => {
      const token = String(
        req.body?.token || req.body?.pushToken || req.body?.fcmToken || ''
      ).trim();
      if (!token) {
        throw new Error('A valid push token is required');
      }
      if (token.length > 4096) {
        throw new Error('Push token cannot exceed 4096 characters');
      }
      return true;
    }),
  body('platform')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .toLowerCase()
    .isIn(PLATFORMS)
    .withMessage(`platform must be one of: ${PLATFORMS.join(', ')}`),
  body('provider')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .toLowerCase()
    .isIn(PROVIDERS)
    .withMessage(`provider must be one of: ${PROVIDERS.join(', ')}`),
  handleValidation,
];

const removePushTokenRules = [
  query('token')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 4096 })
    .withMessage('Push token cannot exceed 4096 characters'),
  body('token')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 4096 })
    .withMessage('Push token cannot exceed 4096 characters'),
  body('all')
    .optional({ values: 'null' })
    .isBoolean()
    .withMessage('all must be a boolean'),
  body().custom((_value, { req }) => {
    const token = String(
      req.body?.token ||
        req.body?.pushToken ||
        req.body?.fcmToken ||
        req.query?.token ||
        ''
    ).trim();
    if (!token && req.body?.all !== true) {
      throw new Error('token is required unless all=true');
    }
    return true;
  }),
  handleValidation,
];

module.exports = {
  registerPushTokenRules,
  removePushTokenRules,
};
