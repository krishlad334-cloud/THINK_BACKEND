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
  handleValidation,
];

module.exports = {
  sendMessageRules,
};
