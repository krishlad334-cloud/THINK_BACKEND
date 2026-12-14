const express = require('express');
const { createUpload, getUploadById } = require('../controllers/uploadController');
const { protect } = require('../middleware/auth');
const { parseMultipartUpload } = require('../middleware/multipartUpload');
const { createUploadRules, idParamRule } = require('../validators');

const router = express.Router();

router.post('/', protect, parseMultipartUpload, createUploadRules, createUpload);
router.get('/:id', idParamRule('id'), getUploadById);

module.exports = router;
