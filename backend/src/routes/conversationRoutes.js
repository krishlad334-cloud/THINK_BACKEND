const express = require('express');
const {
  getConversations,
  sendMessage,
  markConversationRead,
  deleteMessage,
} = require('../controllers/conversationController');
const { protect } = require('../middleware/auth');
const { idParamsRule, idParamRule, sendMessageRules } = require('../validators');

const router = express.Router();

router.use(protect);

router.get('/', getConversations);
router.post('/:id/messages', sendMessageRules, sendMessage);
router.patch('/:id/read', idParamRule('id'), markConversationRead);
router.delete('/:id/messages/:messageId', idParamsRule('id', 'messageId'), deleteMessage);

module.exports = router;
