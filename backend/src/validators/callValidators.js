const { body, param } = require('express-validator');
const { handleValidation } = require('./common');
const { CALL_STATUSES } = require('../models/CallLog');

const commonCallBodyRules = [
  body('callType')
    .optional({ values: 'null' })
    .trim()
    .toLowerCase()
    .isIn(['audio', 'video'])
    .withMessage('callType must be audio or video'),
  body('conversationId')
    .optional({ values: 'null' })
    .isMongoId()
    .withMessage('Invalid conversationId format'),
  body('calleeId')
    .optional({ values: 'null' })
    .isMongoId()
    .withMessage('Invalid calleeId format'),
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
];

const startCallRules = [
  ...commonCallBodyRules,
  body('status')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .toLowerCase()
    .isIn(CALL_STATUSES)
    .withMessage('Invalid call status'),
  body('durationSeconds')
    .optional({ values: 'null' })
    .isFloat({ min: 0, max: 86400 })
    .withMessage('durationSeconds must be a non-negative number'),
  body('reason')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 80 })
    .withMessage('reason cannot exceed 80 characters'),
  body('signaling')
    .optional({ values: 'null' })
    .isBoolean()
    .withMessage('signaling must be a boolean'),
  handleValidation,
];

const initiateCallRules = [
  ...commonCallBodyRules,
  body().custom((_value, { req }) => {
    const hasTarget =
      Boolean(req.body?.conversationId) ||
      Boolean(req.body?.calleeId) ||
      Boolean(String(req.body?.thoughtId || '').trim());
    if (!hasTarget) {
      throw new Error('conversationId, thoughtId, or calleeId is required to initiate a call');
    }
    return true;
  }),
  handleValidation,
];

const callIdParamRules = [
  param('id').isMongoId().withMessage('Invalid id format'),
  handleValidation,
];

const rejectCallRules = [
  param('id').isMongoId().withMessage('Invalid id format'),
  body('reason')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 80 })
    .withMessage('reason cannot exceed 80 characters'),
  handleValidation,
];

const endCallRules = [
  param('id').isMongoId().withMessage('Invalid id format'),
  body('durationSeconds')
    .optional({ values: 'null' })
    .isFloat({ min: 0, max: 86400 })
    .withMessage('durationSeconds must be a non-negative number'),
  body('reason')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 80 })
    .withMessage('reason cannot exceed 80 characters'),
  handleValidation,
];

module.exports = {
  startCallRules,
  initiateCallRules,
  callIdParamRules,
  rejectCallRules,
  endCallRules,
};
