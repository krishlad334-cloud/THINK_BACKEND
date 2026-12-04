const { body, param } = require('express-validator');
const { handleValidation, isEmptyInput } = require('./common');

const jobIdParamRule = [
  param('jobId')
    .trim()
    .notEmpty()
    .withMessage('Job ID is required')
    .isLength({ max: 120 })
    .withMessage('Job ID cannot exceed 120 characters'),
  handleValidation,
];

const applyJobRules = [
  param('jobId')
    .trim()
    .notEmpty()
    .withMessage('Job ID is required')
    .isLength({ max: 120 })
    .withMessage('Job ID cannot exceed 120 characters'),
  body('email')
    .optional({ values: 'falsy' })
    .trim()
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('fullName')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('Full name cannot exceed 120 characters'),
  body('jobTitle')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 160 })
    .withMessage('Job title cannot exceed 160 characters'),
  body('company')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 160 })
    .withMessage('Company cannot exceed 160 characters'),
  body('phone')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 40 })
    .withMessage('Phone cannot exceed 40 characters'),
  body('city')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('City cannot exceed 120 characters'),
  body('resumeLabel')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 160 })
    .withMessage('Resume label cannot exceed 160 characters'),
  body('coverNote')
    .optional({ values: 'null' })
    .isString()
    .isLength({ max: 3000 })
    .withMessage('Cover note cannot exceed 3000 characters'),
  body('yearsExp')
    .optional({ values: 'null' })
    .custom((val) => {
      if (isEmptyInput(val)) return true;
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0 || num > 80) {
        throw new Error('yearsExp must be a non-negative number');
      }
      return true;
    }),
  handleValidation,
];

module.exports = {
  jobIdParamRule,
  applyJobRules,
};
