const { body } = require('express-validator');
const { handleValidation } = require('./common');

const createUploadRules = [
  body('name')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 255 })
    .withMessage('File name cannot exceed 255 characters'),
  body('mimeType')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .isLength({ max: 120 })
    .withMessage('mimeType cannot exceed 120 characters'),
  body('type')
    .optional({ values: 'null' })
    .isString()
    .trim()
    .toLowerCase()
    .isIn(['image', 'video', 'audio', 'document'])
    .withMessage('type must be image, video, audio, or document'),
  body('dataBase64')
    .optional({ values: 'null' })
    .isString()
    .withMessage('dataBase64 must be a base64 string'),
  body().custom((_value, { req }) => {
    if (req.file && Buffer.isBuffer(req.file.buffer)) {
      return true;
    }
    const raw = req.body?.dataBase64;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('File content is required');
    }
    return true;
  }),
  handleValidation,
];

module.exports = {
  createUploadRules,
};
