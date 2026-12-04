const { body } = require('express-validator');
const { handleValidation } = require('./common');

const newsletterRules = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('source')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 50 })
    .withMessage('Source cannot exceed 50 characters'),
  handleValidation,
];

module.exports = {
  newsletterRules,
};
