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
    .custom((value) => {
      if (typeof value === 'string') {
        if (value.trim().length > 200) {
          throw new Error('forwardedFrom cannot exceed 200 characters');
        }
        return true;
      }

      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rawId = value.id ?? value._id;
        if (
          rawId !== undefined &&
          rawId !== null &&
          typeof rawId !== 'string' &&
          typeof rawId !== 'number'
        ) {
          throw new Error('forwardedFrom.id must be a string');
        }
        if (
          value.senderName !== undefined &&
          value.senderName !== null &&
          typeof value.senderName !== 'string'
        ) {
          throw new Error('forwardedFrom.senderName must be a string');
        }
        if (typeof value.senderName === 'string' && value.senderName.trim().length > 120) {
          throw new Error('forwardedFrom.senderName cannot exceed 120 characters');
        }
        return true;
      }

      throw new Error('forwardedFrom must be a string or metadata object');
    }),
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
