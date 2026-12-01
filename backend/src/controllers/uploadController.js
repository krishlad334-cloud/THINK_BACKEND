const Upload = require('../models/Upload');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');

const MAX_FILE_BYTES = 5 * 1024 * 1024;

const formatSizeLabel = (bytes) => {
  if (!bytes || bytes < 1024) return `${Math.max(1, bytes || 1)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const createUpload = async (req, res, next) => {
  try {
    const rawName = String(req.body.name || 'attachment').trim().slice(0, 255);
    const mimeType = String(req.body.mimeType || 'application/octet-stream').trim().slice(0, 120);
    const rawData = String(req.body.dataBase64 || '');

    if (!rawData) {
      return next(new AppError('File content is required.', 400));
    }

    const base64Body = rawData.includes(';base64,')
      ? rawData.split(';base64,')[1]
      : rawData;

    const buffer = Buffer.from(base64Body, 'base64');
    if (!buffer || buffer.length === 0) {
      return next(new AppError('Uploaded file could not be decoded.', 400));
    }
    if (buffer.length > MAX_FILE_BYTES) {
      return next(new AppError('File exceeds the 5 MB upload limit.', 413));
    }

    const type = mimeType.startsWith('image/')
      ? 'image'
      : mimeType.startsWith('video/')
        ? 'video'
        : 'document';

    const doc = await Upload.create({
      owner: req.user._id,
      name: rawName || 'attachment',
      mimeType,
      sizeBytes: buffer.length,
      sizeLabel: formatSizeLabel(buffer.length),
      type,
      data: buffer,
    });

    return sendResponse(res, 201, 'File uploaded to database.', {
      upload: {
        id: String(doc._id),
        name: doc.name,
        mimeType: doc.mimeType,
        size: doc.sizeLabel,
        type: doc.type,
        url: `/uploads/${doc._id}`,
      },
    });
  } catch (err) {
    return next(err);
  }
};

const getUploadById = async (req, res, next) => {
  try {
    const doc = await Upload.findById(req.params.id);
    if (!doc) {
      return next(new AppError('Uploaded file not found.', 404));
    }

    const safeFileName = doc.name.replace(/["\r\n]/g, '_');
    const asciiFileName = safeFileName.replace(/[^\x20-\x7E\\]/g, '_').replace(/\\/g, '_');
    const isActiveMarkup =
      doc.mimeType === 'text/html' || doc.mimeType === 'image/svg+xml';

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', isActiveMarkup ? 'application/octet-stream' : doc.mimeType);
    res.setHeader(
      'Content-Disposition',
      `${isActiveMarkup ? 'attachment' : 'inline'}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`
    );

    return res.send(doc.data);
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  createUpload,
  getUploadById,
};
