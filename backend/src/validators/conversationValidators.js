const { body, param } = require('express-validator');
const { handleValidation } = require('./common');

const sendMessageRules = [
  param('id').isMongoId().withMessage('Invalid conversation ID format'),
  body('text').custom((value, { req }) => {
    const hasText = typeof value === 'string' && value.trim().length > 0;
    const hasAttachments = Array.isArray(req.body.attachments) && req.body.attachments.length > 0;
    if (!hasText && !hasAttachments) {
      throw new Error('Message text or attachment is required');
    }
    if (typeof value === 'string' && value.length > 4000) {
      throw new Error('Message cannot exceed 4000 characters');
    }
    return true;
  }),
  body('attachments')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('attachments must be an array'),
  body('replyTo')
    .optional({ values: 'null' })
    .custom((value) => {
      if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('replyTo must be an object');
      }
      return true;
    }),
  body('forwardedFrom')
    .optional({ values: 'null' })
    .isString()
    .withMessage('forwardedFrom must be a string')
    .trim()
    .isLength({ max: 200 })
    .withMessage('forwardedFrom cannot exceed 200 characters'),
  handleValidation,
];

const reactMessageRules = [
  param('id').isMongoId().withMessage('Invalid conversation ID format'),
  param('messageId').isMongoId().withMessage('Invalid message ID format'),
  body('emoji')
    .trim()
    .notEmpty()
    .withMessage('Emoji is required')
    .isString()
    .withMessage('Emoji must be a string')
    .isLength({ max: 32 })
    .withMessage('Emoji cannot exceed 32 characters')
    .custom((value) => {
      if (
        value.startsWith('$') ||
        value.includes('.') ||
        value === '__proto__' ||
        value === 'constructor' ||
        value === 'prototype'
      ) {
        throw new Error('Invalid reaction emoji');
      }
      return true;
    }),
  handleValidation,
];

module.exports = {
  sendMessageRules,
  reactMessageRules,
};
