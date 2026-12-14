const express = require('express');
const { registerPushToken, removePushToken } = require('../controllers/userController');
const { protect } = require('../middleware/auth');
const { registerPushTokenRules, removePushTokenRules } = require('../validators');

const router = express.Router();

router.use(protect);

router.post('/push-token', registerPushTokenRules, registerPushToken);
router.delete('/push-token', removePushTokenRules, removePushToken);

module.exports = router;
