const express = require('express');
const {
  getConversations,
  getConversationById,
  sendMessage,
  markConversationRead,
  reactToMessage,
  toggleStarMessage,
  hideMessageForMe,
  deleteMessage,
} = require('../controllers/conversationController');
const { protect } = require('../middleware/auth');
const { idParamsRule, idParamRule, sendMessageRules, reactMessageRules } = require('../validators');

const router = express.Router();

router.use(protect);

router.get('/', getConversations);
router.get('/:id', idParamRule('id'), getConversationById);
router.post('/:id/messages', sendMessageRules, sendMessage);
router.patch('/:id/read', idParamRule('id'), markConversationRead);
router.patch('/:id/messages/:messageId/react', reactMessageRules, reactToMessage);
router.patch('/:id/messages/:messageId/star', idParamsRule('id', 'messageId'), toggleStarMessage);
router.patch('/:id/messages/:messageId/hide', idParamsRule('id', 'messageId'), hideMessageForMe);
router.delete('/:id/messages/:messageId', idParamsRule('id', 'messageId'), deleteMessage);

module.exports = router;
