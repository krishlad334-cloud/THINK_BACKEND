const express = require('express');
const { transcribeAudio } = require('../controllers/aiController');
const { protect } = require('../middleware/auth');
const { transcribeRules } = require('../validators');

const router = express.Router();

router.post('/transcribe', protect, transcribeRules, transcribeAudio);

module.exports = router;
