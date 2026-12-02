const express = require('express');
const { createUpload, getUploadById } = require('../controllers/uploadController');
const { protect } = require('../middleware/auth');
const { createUploadRules, mongoIdParamRule } = require('../middleware/validate');

const router = express.Router();

router.post('/', protect, createUploadRules, createUpload);
router.get('/:id', mongoIdParamRule('id'), getUploadById);

module.exports = router;
