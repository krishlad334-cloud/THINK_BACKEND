const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  createReply: notImplementedHandler('Create reply'),
  getRepliesByThought: notImplementedHandler('Fetch replies'),
};
