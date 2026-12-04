const Upload = require('../models/Upload');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const UNSAFE_INLINE_MIME_TYPES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
]);

const formatSizeLabel = (bytes) => {
  if (!bytes || bytes < 1024) return `${Math.max(1, bytes || 1)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const createUpload = async (req, res, next) => {
  try {
    const rawName = String(req.body.name || 'attachment').trim().slice(0, 255);
    const rawData = typeof req.body.dataBase64 === 'string' ? req.body.dataBase64.trim() : '';

    if (!rawData) {
      return next(new AppError('File content is required.', 400));
    }

    const dataUrlMatch = rawData.match(/^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is);
    const inferredMime = dataUrlMatch ? dataUrlMatch[1].trim() : '';
    const mimeType = String(req.body.mimeType || inferredMime || 'application/octet-stream')
      .trim()
      .slice(0, 120);

    const base64MarkerIndex = rawData.indexOf(';base64,');
    const base64Body = dataUrlMatch
      ? dataUrlMatch[2]
      : base64MarkerIndex !== -1
        ? rawData.slice(base64MarkerIndex + 8)
        : rawData;

    const compactBase64 = base64Body.replace(/\s+/g, '');
    if (!compactBase64 || !/^[A-Za-z0-9+/=]+$/.test(compactBase64)) {
      return next(new AppError('Uploaded file must be valid base64 data.', 400));
    }

    const buffer = Buffer.from(compactBase64, 'base64');
    if (!buffer || buffer.length === 0) {
      return next(new AppError('Uploaded file could not be decoded.', 400));
    }
    if (buffer.length > MAX_FILE_BYTES) {
      return next(new AppError('File exceeds the 5 MB upload limit.', 413));
    }

    const normalizedMime = mimeType.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const type = normalizedMime.startsWith('image/')
      ? 'image'
      : normalizedMime.startsWith('video/')
        ? 'video'
        : 'document';

    const doc = await Upload.create({
      owner: req.user._id,
      name: rawName || 'attachment',
      mimeType: normalizedMime,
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
    const baseMime = String(doc.mimeType || 'application/octet-stream')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const isUnsafeInline = UNSAFE_INLINE_MIME_TYPES.has(baseMime);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Type', isUnsafeInline ? 'application/octet-stream' : baseMime || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${isUnsafeInline ? 'attachment' : 'inline'}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`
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
