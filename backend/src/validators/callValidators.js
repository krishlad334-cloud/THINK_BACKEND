const { body, param } = require('express-validator');
const { handleValidation } = require('./common');

const startCallRules = [
  body('callType')
    .optional({ values: 'null' })
    .trim()
    .toLowerCase()
    .isIn(['audio', 'video'])
    .withMessage('callType must be audio or video'),
  body('thoughtId')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('thoughtId cannot exceed 120 characters'),
  body('participantName')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('participantName cannot exceed 120 characters'),
  body('participantAvatar')
    .optional({ values: 'null' })
    .isString()
    .isLength({ max: 1000000 })
    .withMessage('participantAvatar exceeds maximum length'),
  handleValidation,
];

const endCallRules = [
  param('id').isMongoId().withMessage('Invalid id format'),
  body('durationSeconds')
    .optional({ values: 'null' })
    .isFloat({ min: 0, max: 86400 })
    .withMessage('durationSeconds must be a non-negative number'),
  handleValidation,
];

module.exports = {
  startCallRules,
  endCallRules,
};
