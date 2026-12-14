const { body } = require('express-validator');
const { handleValidation } = require('./common');

const transcribeRules = [
  body('mimeType')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('mimeType cannot exceed 120 characters'),
  body().custom((_value, { req }) => {
    const raw = req.body?.dataBase64 ?? req.body?.audioBase64;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('Audio dataBase64 is required');
    }
    return true;
  }),
  handleValidation,
];

module.exports = {
  transcribeRules,
};
