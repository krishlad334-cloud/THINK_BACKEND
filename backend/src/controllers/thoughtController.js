const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  createThought: notImplementedHandler('Submit thought'),
  getThoughts: notImplementedHandler('Thoughts list'),
  getMyThoughts: notImplementedHandler('My thoughts'),
  getThoughtById: notImplementedHandler('Thought lookup'),
  acceptThought: notImplementedHandler('Accept thought'),
  updateThoughtStatus: notImplementedHandler('Update thought status'),
  toggleSaveThought: notImplementedHandler('Toggle save thought'),
  toggleMuteThought: notImplementedHandler('Toggle mute thought'),
};
