const { body, param, query, validationResult } = require('express-validator');
const { AppError } = require('../middleware/errorHandler');

const USER_ROLES = ['user', 'client', 'consultant', 'admin'];
const THOUGHT_CATEGORIES = ['business', 'career', 'personal', 'other'];
const SOLVER_TYPES = ['human', 'ai'];
const THOUGHT_STATUSES = [
  'pending',
  'pending_human',
  'accepted',
  'in_progress',
  'answered',
  'resolved',
  'ai_fallback',
  'closed',
];
const URGENCY_LEVELS = ['Standard', 'Priority', 'Urgent'];
const RESPONDER_TYPES = ['consultant', 'admin', 'AI'];
const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

const normalizeCategory = (value) => {
  if (typeof value !== 'string') return value;
  const v = value.trim().toLowerCase();
  if (THOUGHT_CATEGORIES.includes(v)) return v;
  if (
    v.includes('business') ||
    v.includes('strategy') ||
    v.includes('startup') ||
    v.includes('product') ||
    v.includes('marketing') ||
    v.includes('growth') ||
    v.includes('technology') ||
    /\bit\b/.test(v)
  ) {
    return 'business';
  }
  if (v.includes('career') || v.includes('job') || v.includes('education') || v.includes('learning')) {
    return 'career';
  }
  if (v.includes('personal') || v.includes('mindset') || v.includes('life')) return 'personal';
  if (v.includes('general')) return 'other';
  return v;
};

const handleValidation = (req, _res, next) => {
  const result = validationResult(req);
  if (result.isEmpty()) return next();

  const errors = result.array().map((err) => ({
    field: err.path || err.param,
    message: err.msg,
  }));

  return next(new AppError(errors[0].message, 400, { errors }));
};

const avatarFieldRule = () =>
  body('avatar')
    .optional({ nullable: true })
    .isString()
    .withMessage('Avatar must be a string URL or image data')
    .isLength({ max: 1000000 })
    .withMessage('Profile photo is too large (max ~750 KB)')
    .custom((val) => {
      if (!val) return true;
      const trimmed = val.trim();
      if (
        trimmed.startsWith('data:image/') ||
        trimmed.startsWith('https://') ||
        trimmed.startsWith('http://') ||
        trimmed.startsWith('/uploads/') ||
        trimmed.startsWith('/api/uploads/')
      ) {
        return true;
      }
      throw new Error('Avatar must be a valid image data URL or HTTP(S) URL');
    });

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
    .customSanitizer((val) => String(val).replace(/\D/g, ''))
    .isLength({ min: 10, max: 15 })
    .withMessage('Mobile number must be between 10 and 15 digits'),
  body('password')
    .notEmpty()
    .withMessage('Password is required')
    .isString()
    .withMessage('Password must be a string')
    .isLength({ min: 6, max: 128 })
    .withMessage('Password must be at least 6 characters'),
  body('role')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(['user', 'client', 'consultant'])
    .withMessage('Public signup role must be user, client, or consultant'),
  avatarFieldRule(),
  handleValidation,
];

const loginRules = [
  body('identifier')
    .custom((value, { req }) => {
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
    .optional({ nullable: true })
    .custom((val) => {
      if (val === null || val === undefined || String(val).trim() === '') return true;
      const digits = String(val).replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) {
        throw new Error('Mobile number must be between 10 and 15 digits');
      }
      return true;
    }),
  avatarFieldRule(),
  body('headline')
    .optional()
    .trim()
    .isLength({ max: 140 })
    .withMessage('Headline cannot exceed 140 characters'),
  body('bio')
    .optional()
    .trim()
    .isLength({ max: 1000 })
    .withMessage('Bio cannot exceed 1000 characters'),
  body('location')
    .optional()
    .trim()
    .isLength({ max: 120 })
    .withMessage('Location cannot exceed 120 characters'),
  body('responseTime')
    .optional()
    .trim()
    .isLength({ max: 60 })
    .withMessage('Response time cannot exceed 60 characters'),
  body('hourlyRate')
    .optional()
    .custom((val) => {
      if (val === '' || val === null || val === undefined) return true;
      const num = Number(val);
      if (Number.isNaN(num) || num < 0 || num > 100000) {
        throw new Error('Hourly rate must be a valid non-negative amount');
      }
      return true;
    }),
  body('skills').optional().isArray().withMessage('Skills must be an array'),
  body('services').optional().isArray().withMessage('Services must be an array'),
  body('experience').optional().isArray().withMessage('Experience must be an array'),
  body('education').optional().isArray().withMessage('Education must be an array'),
  body('certifications').optional().isArray().withMessage('Certifications must be an array'),
  body('portfolio').optional().isArray().withMessage('Portfolio must be an array'),
  body('preferences').optional().isObject().withMessage('Preferences must be an object'),
  body('resumeProfile')
    .optional({ nullable: true })
    .custom((val) => {
      if (val === null || (typeof val === 'object' && !Array.isArray(val))) return true;
      throw new Error('resumeProfile must be an object or null');
    }),
  body('role')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(USER_ROLES)
    .withMessage(`Role must be one of: ${USER_ROLES.join(', ')}`),
  body('isVerified').optional().isBoolean().withMessage('isVerified must be a boolean'),
  body('assessmentPassed').optional().isBoolean().withMessage('assessmentPassed must be a boolean'),
  body('assessmentScore')
    .optional()
    .isString()
    .trim()
    .isLength({ max: 50 })
    .withMessage('assessmentScore cannot exceed 50 characters'),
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
  body('mobile')
    .trim()
    .notEmpty()
    .withMessage('Registered mobile number is required')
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

const createThoughtRules = [
  body('name')
    .if((val, { req }) => !req.user || (val !== undefined && String(val).trim() !== ''))
    .trim()
    .notEmpty()
    .withMessage('Name is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('Name must be between 2 and 100 characters'),
  body('email')
    .if((val, { req }) => !req.user || (val !== undefined && String(val).trim() !== ''))
    .trim()
    .notEmpty()
    .withMessage('Email is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('title')
    .optional()
    .trim()
    .isLength({ max: 200 })
    .withMessage('Title cannot exceed 200 characters'),
  body('description')
    .optional()
    .trim()
    .isLength({ max: 3000 })
    .withMessage('Description cannot exceed 3000 characters'),
  body('message')
    .custom((value, { req }) => {
      const composed = (value || req.body.description || req.body.title || '').trim();
      if (!composed) {
        throw new Error('Thought message is required');
      }
      if (composed.length > 3000) {
        throw new Error('Thought message cannot exceed 3000 characters');
      }
      return true;
    })
    .customSanitizer((value, { req }) => {
      if (typeof value === 'string' && value.trim()) return value.trim();
      const title = (req.body.title || '').trim();
      const desc = (req.body.description || '').trim();
      return title && desc ? `${title}\n\n${desc}` : title || desc;
    }),
  body('category')
    .optional()
    .customSanitizer(normalizeCategory)
    .isIn(THOUGHT_CATEGORIES)
    .withMessage(`Category must be one of: ${THOUGHT_CATEGORIES.join(', ')}`),
  body('solverType')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(SOLVER_TYPES)
    .withMessage(`Solver type must be one of: ${SOLVER_TYPES.join(', ')}`),
  body('urgency')
    .optional()
    .trim()
    .isIn(URGENCY_LEVELS)
    .withMessage(`Urgency must be one of: ${URGENCY_LEVELS.join(', ')}`),
  body('attachments')
    .optional()
    .isArray()
    .withMessage('attachments must be an array'),
  handleValidation,
];

const listThoughtsRules = [
  query('page')
    .optional()
    .isInt({ min: 1, max: 10000 })
    .withMessage('Page must be between 1 and 10000')
    .toInt(),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('Limit must be between 1 and 100')
    .toInt(),
  query('status')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(THOUGHT_STATUSES)
    .withMessage(`Status must be one of: ${THOUGHT_STATUSES.join(', ')}`),
  query('category')
    .optional()
    .customSanitizer(normalizeCategory)
    .isIn(THOUGHT_CATEGORIES)
    .withMessage(`Category must be one of: ${THOUGHT_CATEGORIES.join(', ')}`),
  query('solverType')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(SOLVER_TYPES)
    .withMessage(`Solver type must be one of: ${SOLVER_TYPES.join(', ')}`),
  handleValidation,
];

const idParamRule = (paramName = 'id') => [
  param(paramName)
    .trim()
    .matches(SAFE_ID_REGEX)
    .withMessage(`Invalid ${paramName} format`),
  handleValidation,
];

const updateStatusRules = [
  param('id').trim().matches(SAFE_ID_REGEX).withMessage('Invalid thought ID format'),
  body('status')
    .trim()
    .toLowerCase()
    .notEmpty()
    .withMessage('Status is required')
    .isIn(THOUGHT_STATUSES)
    .withMessage(`Status must be one of: ${THOUGHT_STATUSES.join(', ')}`),
  handleValidation,
];

const createReplyRules = [
  body('thought')
    .custom((value, { req }) => {
      const thoughtId = value || req.body.thoughtId;
      if (!thoughtId) {
        throw new Error('Thought ID is required');
      }
      if (!SAFE_ID_REGEX.test(String(thoughtId).trim())) {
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
    .optional()
    .trim()
    .isIn(RESPONDER_TYPES)
    .withMessage(`Responder type must be one of: ${RESPONDER_TYPES.join(', ')}`),
  body('actionChecklist')
    .optional()
    .isArray()
    .withMessage('actionChecklist must be an array of strings'),
  handleValidation,
];

const sendMessageRules = [
  param('id').trim().matches(SAFE_ID_REGEX).withMessage('Invalid conversation ID format'),
  body('text')
    .custom((value, { req }) => {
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
    .optional()
    .isArray()
    .withMessage('attachments must be an array'),
  handleValidation,
];

const newsletterRules = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email is required')
    .isEmail()
    .withMessage('Please provide a valid email address')
    .toLowerCase(),
  body('source')
    .optional()
    .trim()
    .isLength({ max: 50 })
    .withMessage('Source cannot exceed 50 characters'),
  handleValidation,
];

const createUploadRules = [
  body('name')
    .optional()
    .isString()
    .trim()
    .isLength({ max: 255 })
    .withMessage('File name cannot exceed 255 characters'),
  body('mimeType')
    .optional()
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('mimeType cannot exceed 120 characters'),
  body('dataBase64')
    .notEmpty()
    .withMessage('File content is required')
    .isString()
    .withMessage('dataBase64 must be a base64 string'),
  handleValidation,
];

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
  body('coverNote')
    .optional()
    .isString()
    .isLength({ max: 3000 })
    .withMessage('Cover note cannot exceed 3000 characters'),
  body('yearsExp')
    .optional()
    .isFloat({ min: 0, max: 80 })
    .withMessage('yearsExp must be a non-negative number'),
  handleValidation,
];

const startCallRules = [
  body('callType')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(['audio', 'video'])
    .withMessage('callType must be audio or video'),
  body('thoughtId')
    .optional()
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('thoughtId cannot exceed 120 characters'),
  body('participantName')
    .optional()
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('participantName cannot exceed 120 characters'),
  body('participantAvatar')
    .optional()
    .isString()
    .isLength({ max: 1000000 })
    .withMessage('participantAvatar exceeds maximum length'),
  handleValidation,
];

const endCallRules = [
  param('id').trim().matches(SAFE_ID_REGEX).withMessage('Invalid id format'),
  body('durationSeconds')
    .optional()
    .isFloat({ min: 0, max: 86400 })
    .withMessage('durationSeconds must be a non-negative number'),
  handleValidation,
];

module.exports = {
  registerRules,
  loginRules,
  updateProfileRules,
  resetPasswordRules,
  createThoughtRules,
  listThoughtsRules,
  idParamRule,
  updateStatusRules,
  createReplyRules,
  sendMessageRules,
  newsletterRules,
  createUploadRules,
  jobIdParamRule,
  applyJobRules,
  startCallRules,
  endCallRules,
};
