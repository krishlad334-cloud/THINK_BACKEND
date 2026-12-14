const common = require('./common');
const authValidators = require('./authValidators');
const thoughtValidators = require('./thoughtValidators');
const replyValidators = require('./replyValidators');
const conversationValidators = require('./conversationValidators');
const uploadValidators = require('./uploadValidators');
const jobValidators = require('./jobValidators');
const callValidators = require('./callValidators');
const newsletterValidators = require('./newsletterValidators');
const userValidators = require('./userValidators');
const aiValidators = require('./aiValidators');

module.exports = {
  ...common,
  ...authValidators,
  ...thoughtValidators,
  ...replyValidators,
  ...conversationValidators,
  ...uploadValidators,
  ...jobValidators,
  ...callValidators,
  ...newsletterValidators,
  ...userValidators,
  ...aiValidators,
};
