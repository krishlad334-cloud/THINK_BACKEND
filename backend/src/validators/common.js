const { body, param, validationResult } = require('express-validator');
const { AppError } = require('../middleware/errorHandler');
const { THOUGHT_CATEGORIES } = require('../models/Thought');

const handleValidation = (req, _res, next) => {
  const result = validationResult(req);
  if (result.isEmpty()) return next();

  const errors = result.array().map((err) => ({
    field: err.path || err.param,
    message: err.msg,
  }));

  return next(new AppError(errors[0].message, 400, { errors }));
};

const idParamRule = (paramName = 'id') => [
  param(paramName).isMongoId().withMessage(`Invalid ${paramName} format`),
  handleValidation,
];

const idParamsRule = (...paramNames) => [
  ...paramNames.map((name) => param(name).isMongoId().withMessage(`Invalid ${name} format`)),
  handleValidation,
];

const isEmptyInput = (val) =>
  val === undefined || val === null || val === 'null' || String(val).trim() === '';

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
  if (
    v.includes('career') ||
    v.includes('job') ||
    v.includes('education') ||
    v.includes('learning')
  ) {
    return 'career';
  }
  if (v.includes('personal') || v.includes('mindset') || v.includes('life')) return 'personal';
  if (v.includes('general')) return 'other';
  return v;
};

const avatarFieldRule = () =>
  body('avatar')
    .optional({ values: 'null' })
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

module.exports = {
  handleValidation,
  idParamRule,
  idParamsRule,
  isEmptyInput,
  normalizeCategory,
  avatarFieldRule,
};
