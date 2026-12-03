const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  createUpload: notImplementedHandler('File upload'),
  getUploadById: notImplementedHandler('File download'),
};
