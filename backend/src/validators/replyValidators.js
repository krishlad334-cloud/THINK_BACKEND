const { body } = require('express-validator');
const { RESPONDER_TYPES } = require('../models/Reply');
const { handleValidation } = require('./common');

const normalizeResponderType = (value) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'ai') return 'AI';
  if (lower === 'consultant' || lower === 'admin') return lower;
  return trimmed;
};

const createReplyRules = [
  body('thought').custom((value, { req }) => {
    const thoughtId = value || req.body.thoughtId;
    if (!thoughtId) {
      throw new Error('Thought ID is required');
    }
    if (!/^[a-fA-F0-9]{24}$/.test(String(thoughtId))) {
      throw new Error('Invalid thought ID format');
    }
    return true;
  }),
  body('message')
    .trim()
    .notEmpty()
    .withMessage('Reply message is required')
    .isLength({ min: 2, max: 5000 })
    .withMessage('Reply must be between 2 and 5000 characters'),
  body('responderType')
    .optional({ values: 'null' })
    .customSanitizer(normalizeResponderType)
    .isIn(RESPONDER_TYPES)
    .withMessage(`Responder type must be one of: ${RESPONDER_TYPES.join(', ')}`),
  body('actionChecklist')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('actionChecklist must be an array of strings'),
  handleValidation,
];

module.exports = {
  normalizeResponderType,
  createReplyRules,
};
