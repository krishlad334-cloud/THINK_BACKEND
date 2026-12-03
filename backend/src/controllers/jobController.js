const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  getJobsState: notImplementedHandler('Jobs state'),
  toggleSaveJob: notImplementedHandler('Toggle save job'),
  applyToJob: notImplementedHandler('Job application'),
};
