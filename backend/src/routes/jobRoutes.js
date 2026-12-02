const express = require('express');
const { getJobsState, toggleSaveJob, applyToJob } = require('../controllers/jobController');
const { protect } = require('../middleware/auth');
const { jobIdParamRule, applyJobRules } = require('../middleware/validate');

const router = express.Router();

router.use(protect);

router.get('/state', getJobsState);
router.post('/:jobId/save', jobIdParamRule, toggleSaveJob);
router.post('/:jobId/apply', applyJobRules, applyToJob);

module.exports = router;
