const express = require('express');
const {
  register,
  login,
  forgotPassword,
  resetPassword,
  getMe,
  updateMe,
  getConsultants,
} = require('../controllers/authController');
const { protect } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimiters');
const {
  registerRules,
  loginRules,
  updateProfileRules,
  forgotPasswordRules,
  resetPasswordRules,
} = require('../middleware/validate');

const router = express.Router();

router.post('/register', authLimiter, registerRules, register);
router.post('/login', authLimiter, loginRules, login);
router.post('/forgot-password', authLimiter, forgotPasswordRules, forgotPassword);
router.post('/reset-password', authLimiter, resetPasswordRules, resetPassword);
router.get('/me', protect, getMe);
router.patch('/me', protect, updateProfileRules, updateMe);
router.get('/consultants', getConsultants);

module.exports = router;
