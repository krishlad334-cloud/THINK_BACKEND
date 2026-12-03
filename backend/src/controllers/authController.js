const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  register: notImplementedHandler('User registration'),
  login: notImplementedHandler('User login'),
  resetPassword: notImplementedHandler('Password reset'),
  getMe: notImplementedHandler('Current user profile'),
  updateMe: notImplementedHandler('Profile update'),
  getConsultants: notImplementedHandler('Consultants directory'),
};
