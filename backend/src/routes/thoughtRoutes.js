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
const { protect, optionalProtect, restrictTo } = require('../middleware/auth');
const { thoughtSubmitLimiter } = require('../middleware/rateLimiters');
const {
  createThoughtRules,
  listThoughtsRules,
  mongoIdParamRule,
  updateStatusRules,
} = require('../middleware/validate');

const router = express.Router();

router.get('/my', protect, listThoughtsRules, getMyThoughts);
router.post('/', thoughtSubmitLimiter, optionalProtect, createThoughtRules, createThought);
router.get('/', protect, restrictTo('consultant', 'admin'), listThoughtsRules, getThoughts);
router.get('/:id', optionalProtect, mongoIdParamRule('id'), getThoughtById);
router.post('/:id/accept', protect, restrictTo('consultant', 'admin'), mongoIdParamRule('id'), acceptThought);
router.patch('/:id/status', protect, restrictTo('consultant', 'admin'), updateStatusRules, updateThoughtStatus);
router.post('/:id/save', protect, mongoIdParamRule('id'), toggleSaveThought);
router.patch('/:id/mute', protect, mongoIdParamRule('id'), toggleMuteThought);

module.exports = router;
