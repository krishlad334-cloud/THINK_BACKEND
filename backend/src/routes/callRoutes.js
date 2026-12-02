const express = require('express');
const { getCalls, startCall, endCall } = require('../controllers/callController');
const { protect } = require('../middleware/auth');
const { startCallRules, endCallRules } = require('../middleware/validate');

const router = express.Router();

router.use(protect);

router.get('/', getCalls);
router.post('/', startCallRules, startCall);
router.patch('/:id/end', endCallRules, endCall);

module.exports = router;
