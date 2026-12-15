const { body, param, query } = require('express-validator');
const {
  THOUGHT_CATEGORIES,
  SOLVER_TYPES,
  THOUGHT_STATUSES,
  URGENCY_LEVELS,
} = require('../models/Thought');
const { handleValidation, isEmptyInput, normalizeCategory } = require('./common');

const composeThoughtMessage = (value, bodyObj = {}) => {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const title = typeof bodyObj.title === 'string' ? bodyObj.title.trim() : '';
  const desc = typeof bodyObj.description === 'string' ? bodyObj.description.trim() : '';
  if (title && desc) return `${title}\n\n${desc}`;
  return title || desc;
};

const shouldValidateAuthorField = (val, { req }) =>
  !req.user || (val !== undefined && val !== null && String(val).trim() !== '');

const createThoughtRules = [
  body('name')
    .if(shouldValidateAuthorField)
    .trim()
    .notEmpty()
    .withMessage('Name is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('Name must be between 2 and 100 characters'),
  body('email')
    .if(shouldValidateAuthorField)
    .trim()
    .notEmpty()
    .withMessage('Email is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('title')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 200 })
    .withMessage('Title cannot exceed 200 characters'),
  body('description')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 3000 })
    .withMessage('Description cannot exceed 3000 characters'),
  body('message')
    .custom((value, { req }) => {
      const composed = composeThoughtMessage(value, req.body);
      if (!composed) {
        throw new Error('Thought message is required');
      }
      if (composed.length > 3000) {
        throw new Error('Thought message cannot exceed 3000 characters');
      }
      return true;
    })
    .customSanitizer((value, { req }) => composeThoughtMessage(value, req.body)),
  body('category')
    .customSanitizer((value) => {
      if (isEmptyInput(value)) return 'other';
      return normalizeCategory(value);
    })
    .isIn(THOUGHT_CATEGORIES)
    .withMessage(`Category must be one of: ${THOUGHT_CATEGORIES.join(', ')}`),
  body('solverType')
    .customSanitizer((value) => (isEmptyInput(value) ? undefined : value))
    .optional({ values: 'null' })
    .trim()
    .toLowerCase()
    .isIn(SOLVER_TYPES)
    .withMessage(`Solver type must be one of: ${SOLVER_TYPES.join(', ')}`),
  body('urgency')
    .customSanitizer((value) => (isEmptyInput(value) ? undefined : value))
    .optional({ values: 'null' })
    .trim()
    .isIn(URGENCY_LEVELS)
    .withMessage(`Urgency must be one of: ${URGENCY_LEVELS.join(', ')}`),
  body('attachments')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('attachments must be an array'),
  body('preferredConsultantId')
    .optional({ values: 'null' })
    .custom((value) => {
      if (value === '' || value === null || value === undefined) return true;
      if (!/^[a-fA-F0-9]{24}$/.test(String(value).trim())) {
        throw new Error('Invalid preferredConsultantId format');
      }
      return true;
    }),
  handleValidation,
];

const listThoughtsRules = [
  query('page')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 10000 })
    .withMessage('Page must be between 1 and 10000')
    .toInt(),
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 100 })
    .withMessage('Limit must be between 1 and 100')
    .toInt(),
  query('status')
    .optional({ values: 'falsy' })
    .trim()
    .toLowerCase()
    .isIn(THOUGHT_STATUSES)
    .withMessage(`Status must be one of: ${THOUGHT_STATUSES.join(', ')}`),
  query('category')
    .optional({ values: 'falsy' })
    .customSanitizer(normalizeCategory)
    .isIn(THOUGHT_CATEGORIES)
    .withMessage(`Category must be one of: ${THOUGHT_CATEGORIES.join(', ')}`),
  query('solverType')
    .optional({ values: 'falsy' })
    .trim()
    .toLowerCase()
    .isIn(SOLVER_TYPES)
    .withMessage(`Solver type must be one of: ${SOLVER_TYPES.join(', ')}`),
  handleValidation,
];

const updateStatusRules = [
  param('id').isMongoId().withMessage('Invalid thought ID format'),
  body('status')
    .trim()
    .toLowerCase()
    .notEmpty()
    .withMessage('Status is required')
    .isIn(THOUGHT_STATUSES)
    .withMessage(`Status must be one of: ${THOUGHT_STATUSES.join(', ')}`),
  handleValidation,
];

module.exports = {
  composeThoughtMessage,
  createThoughtRules,
  listThoughtsRules,
  updateStatusRules,
};
