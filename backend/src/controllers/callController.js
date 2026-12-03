const { notImplementedHandler } = require('../middleware/errorHandler');

module.exports = {
  getCalls: notImplementedHandler('Call logs'),
  startCall: notImplementedHandler('Start call'),
  endCall: notImplementedHandler('End call'),
};
