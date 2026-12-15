const express = require('express');
const { getTranscribeStatus, transcribeAudio } = require('../controllers/aiController');
const { protect } = require('../middleware/auth');
const { transcribeRules } = require('../validators');

const router = express.Router();

router.get('/transcribe/status', getTranscribeStatus);
router.post('/transcribe', protect, transcribeRules, transcribeAudio);

module.exports = router;
