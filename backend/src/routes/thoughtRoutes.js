const express = require('express');
const {
  createThought,
  getThoughts,
  getMyThoughts,
  getThoughtById,
  acceptThought,
  updateThoughtStatus,
  toggleSaveThought,
  toggleMuteThought,
} = require('../controllers/thoughtController');
const { createReply } = require('../controllers/replyController');
const { protect, optionalProtect, restrictTo } = require('../middleware/auth');
const { thoughtSubmitLimiter } = require('../middleware/rateLimiters');
const {
  createThoughtRules,
  createReplyRules,
  listThoughtsRules,
  idParamRule,
  updateStatusRules,
} = require('../validators');

const router = express.Router();

router.get('/my', protect, listThoughtsRules, getMyThoughts);
router.post('/', thoughtSubmitLimiter, optionalProtect, createThoughtRules, createThought);
router.get('/', protect, restrictTo('consultant', 'admin'), listThoughtsRules, getThoughts);
router.get('/:id', optionalProtect, idParamRule('id'), getThoughtById);
router.post('/:id/accept', protect, restrictTo('consultant', 'admin'), idParamRule('id'), acceptThought);
router.patch('/:id/status', protect, restrictTo('consultant', 'admin'), updateStatusRules, updateThoughtStatus);
router.post(
  '/:id/replies',
  protect,
  restrictTo('consultant', 'admin'),
  idParamRule('id'),
  (req, _res, next) => {
    if (!req.body.thought && !req.body.thoughtId) {
      req.body.thought = req.params.id;
    }
    next();
  },
  createReplyRules,
  createReply
);
router.post('/:id/save', protect, idParamRule('id'), toggleSaveThought);
router.patch('/:id/mute', protect, idParamRule('id'), toggleMuteThought);

module.exports = router;
