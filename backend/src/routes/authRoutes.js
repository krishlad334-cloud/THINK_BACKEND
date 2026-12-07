const express = require('express');
const {
  register,
  login,
  sendPasswordResetOtp,
  resetPassword,
  getMe,
  updateMe,
  getConsultants,
  verifySession,
  logoutSession,
} = require('../controllers/authController');
const { protect } = require('../middleware/auth');
const { authLimiter, sessionCheckLimiter } = require('../middleware/rateLimiters');
const {
  registerRules,
  loginRules,
  updateProfileRules,
  sendPasswordResetOtpRules,
  resetPasswordRules,
} = require('../validators');

const router = express.Router();

router.post('/register', authLimiter, registerRules, register);
router.post('/login', authLimiter, loginRules, login);
router.post('/logout', sessionCheckLimiter, logoutSession);
router.post('/session/verify', sessionCheckLimiter, verifySession);
router.get('/session/verify', sessionCheckLimiter, verifySession);
router.post('/forgot-password/send-otp', authLimiter, sendPasswordResetOtpRules, sendPasswordResetOtp);
router.post('/reset-password', authLimiter, resetPasswordRules, resetPassword);
router.get('/me', protect, getMe);
router.patch('/me', protect, updateProfileRules, updateMe);
router.get('/consultants', getConsultants);

module.exports = router;
