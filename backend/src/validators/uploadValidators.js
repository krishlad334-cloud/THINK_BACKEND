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
    .notEmpty()
    .withMessage('File content is required')
    .isString()
    .withMessage('dataBase64 must be a base64 string'),
  handleValidation,
];

module.exports = {
  createUploadRules,
};
