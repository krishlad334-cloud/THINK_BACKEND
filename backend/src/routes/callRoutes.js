const express = require('express');
const { getCalls, startCall, endCall } = require('../controllers/callController');
const { protect } = require('../middleware/auth');
const { mongoIdParamRule } = require('../middleware/validate');

const router = express.Router();

router.use(protect);

router.get('/', getCalls);
router.post('/', startCall);
router.patch('/:id/end', mongoIdParamRule('id'), endCall);

module.exports = router;
