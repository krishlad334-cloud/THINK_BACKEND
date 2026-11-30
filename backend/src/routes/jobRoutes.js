const express = require('express');
const { getJobsState, toggleSaveJob, applyToJob } = require('../controllers/jobController');
const { protect } = require('../middleware/auth');

const router = express.Router();

router.use(protect);

router.get('/state', getJobsState);
router.post('/:jobId/save', toggleSaveJob);
router.post('/:jobId/apply', applyToJob);

module.exports = router;
