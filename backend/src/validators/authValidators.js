const { body } = require('express-validator');
const { USER_ROLES } = require('../models/User');
const { handleValidation, avatarFieldRule, isEmptyInput } = require('./common');

const registerRules = [
  body('name')
    .trim()
    .notEmpty()
    .withMessage('Name is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('Name must be between 2 and 100 characters'),
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('mobile')
    .optional({ values: 'falsy' })
    .custom((val) => {
      if (isEmptyInput(val)) return true;
      const digits = String(val).replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) {
        throw new Error('Mobile number must be between 10 and 15 digits');
      }
      return true;
    })
    .customSanitizer((val) => (isEmptyInput(val) ? '' : String(val).replace(/\D/g, ''))),
  body('password')
    .notEmpty()
    .withMessage('Password is required')
    .isString()
    .withMessage('Password must be a string')
    .isLength({ min: 6, max: 128 })
    .withMessage('Password must be at least 6 characters'),
  body('role')
    .optional({ values: 'null' })
    .trim()
    .toLowerCase()
    .isIn(['user', 'client', 'consultant'])
    .withMessage('Public signup role must be user, client, or consultant'),
  avatarFieldRule(),
  handleValidation,
];

const loginRules = [
  body('identifier').custom((value, { req }) => {
    const raw = String(value || req.body.email || req.body.mobile || '').trim();
    if (!raw) {
      throw new Error('Email or mobile number is required');
    }
    return true;
  }),
  body('password')
    .notEmpty()
    .withMessage('Password is required')
    .isString()
    .withMessage('Password must be a string'),
  handleValidation,
];

const updateProfileRules = [
  body('name')
    .optional()
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Name must be between 2 and 100 characters'),
  body('email')
    .optional()
    .trim()
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('mobile')
    .optional({ values: 'null' })
    .custom((val) => {
      if (isEmptyInput(val)) return true;
      const digits = String(val).replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) {
        throw new Error('Mobile number must be between 10 and 15 digits');
      }
      return true;
    }),
  avatarFieldRule(),
  body('headline')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 140 })
    .withMessage('Headline cannot exceed 140 characters'),
  body('bio')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 1000 })
    .withMessage('Bio cannot exceed 1000 characters'),
  body('location')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 120 })
    .withMessage('Location cannot exceed 120 characters'),
  body('responseTime')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 60 })
    .withMessage('Response time cannot exceed 60 characters'),
  body('hourlyRate')
    .optional({ values: 'null' })
    .custom((val) => {
      if (isEmptyInput(val)) return true;
      const num = Number(val);
      if (Number.isNaN(num) || num < 0 || num > 100000) {
        throw new Error('Hourly rate must be a valid non-negative amount');
      }
      return true;
    }),
  body('skills').optional({ values: 'null' }).isArray().withMessage('Skills must be an array'),
  body('services').optional({ values: 'null' }).isArray().withMessage('Services must be an array'),
  body('experience').optional({ values: 'null' }).isArray().withMessage('Experience must be an array'),
  body('education').optional({ values: 'null' }).isArray().withMessage('Education must be an array'),
  body('certifications')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('Certifications must be an array'),
  body('portfolio').optional({ values: 'null' }).isArray().withMessage('Portfolio must be an array'),
  body('savedThoughts')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('savedThoughts must be an array'),
  body('savedJobIds')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('savedJobIds must be an array'),
  body('mutedThoughtIds')
    .optional({ values: 'null' })
    .isArray()
    .withMessage('mutedThoughtIds must be an array'),
  body('preferences')
    .optional({ values: 'null' })
    .isObject()
    .withMessage('Preferences must be an object'),
  body('resumeProfile')
    .optional({ values: 'null' })
    .custom((val) => {
      if (val === null || (typeof val === 'object' && !Array.isArray(val))) return true;
      throw new Error('resumeProfile must be an object or null');
    }),
  body('role')
    .optional({ values: 'null' })
    .trim()
    .toLowerCase()
    .isIn(USER_ROLES)
    .withMessage(`Role must be one of: ${USER_ROLES.join(', ')}`),
  body('isVerified')
    .optional({ values: 'null' })
    .isBoolean()
    .withMessage('isVerified must be a boolean'),
  body('assessmentPassed')
    .optional({ values: 'null' })
    .isBoolean()
    .withMessage('assessmentPassed must be a boolean'),
  body('assessmentScore')
    .optional({ values: 'null' })
    .custom((val) => {
      if (typeof val !== 'string' && (typeof val !== 'number' || !Number.isFinite(val))) {
        throw new Error('assessmentScore must be a string or number');
      }
      if (String(val).trim().length > 50) {
        throw new Error('assessmentScore cannot exceed 50 characters');
      }
      return true;
    })
    .customSanitizer((val) => String(val).trim()),
  handleValidation,
];

const sendPasswordResetOtpRules = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email address is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  handleValidation,
];

const resetPasswordRules = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email address is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('otp')
    .optional({ values: 'falsy' })
    .trim()
    .matches(/^\d{6}$/)
    .withMessage('Verification code must be a 6-digit number'),
  body('mobile')
    .if((_val, { req }) => !String(req.body?.otp || '').trim())
    .trim()
    .notEmpty()
    .withMessage('Registered mobile number or verification code is required')
    .customSanitizer((val) => String(val).replace(/\D/g, ''))
    .isLength({ min: 10, max: 15 })
    .withMessage('Mobile number must be between 10 and 15 digits'),
  body('mobile')
    .if((val, { req }) => Boolean(String(req.body?.otp || '').trim()) && !isEmptyInput(val))
    .customSanitizer((val) => String(val).replace(/\D/g, ''))
    .isLength({ min: 10, max: 15 })
    .withMessage('Mobile number must be between 10 and 15 digits'),
  body('newPassword')
    .notEmpty()
    .withMessage('New password is required')
    .isString()
    .withMessage('New password must be a string')
    .isLength({ min: 6, max: 128 })
    .withMessage('New password must be at least 6 characters'),
  handleValidation,
];

module.exports = {
  registerRules,
  loginRules,
  updateProfileRules,
  sendPasswordResetOtpRules,
  resetPasswordRules,
};
