const path = require('path');
const Upload = require('../models/Upload');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const AUDIO_EXTENSION_MIME_MAP = {
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
};
const IMAGE_EXTENSION_MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/opus',
]);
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

const RESPONSE_AUDIO_MIME_ALIASES = {
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
};

const formatSizeLabel = (bytes) => {
  if (!bytes || bytes < 1024) return `${Math.max(1, bytes || 1)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const createUpload = async (req, res, next) => {
  try {
    const isMultipartFile = Boolean(req.file && Buffer.isBuffer(req.file.buffer));
    const rawName = String(
      req.body?.name || (isMultipartFile ? req.file.originalname : '') || 'attachment'
    )
      .trim()
      .slice(0, 255);
    const ext = path.extname(rawName).toLowerCase();
    const typeHint = String(req.body?.type || '').trim().toLowerCase();

    let buffer;
    let explicitMime = '';

    if (isMultipartFile) {
      buffer = req.file.buffer;
      explicitMime = String(req.body?.mimeType || req.file.mimetype || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    } else {
      const rawData = typeof req.body.dataBase64 === 'string' ? req.body.dataBase64.trim() : '';

      if (!rawData) {
        return next(new AppError('File content is required.', 400));
      }

      const dataUrlMatch = rawData.match(/^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is);
      const inferredMime = dataUrlMatch ? dataUrlMatch[1].trim() : '';
      explicitMime = String(req.body.mimeType || inferredMime || '')
        .split(';')[0]
        .trim()
        .toLowerCase();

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

      buffer = Buffer.from(compactBase64, 'base64');
    }

    const extensionMime =
      AUDIO_EXTENSION_MIME_MAP[ext] ||
      IMAGE_EXTENSION_MIME_MAP[ext] ||
      (ext === '.pdf' ? 'application/pdf' : ext === '.txt' ? 'text/plain' : '');
    const mimeType = (
      explicitMime && explicitMime !== 'application/octet-stream'
        ? explicitMime
        : extensionMime || explicitMime || 'application/octet-stream'
    ).slice(0, 120);

    if (!buffer || buffer.length === 0) {
      return next(new AppError('Uploaded file could not be decoded.', 400));
    }
    if (buffer.length > MAX_FILE_BYTES) {
      return next(new AppError('File exceeds the 5 MB upload limit.', 413));
    }

    const normalizedMime = mimeType.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const isAudioMime = normalizedMime.startsWith('audio/') || ALLOWED_AUDIO_MIMES.has(normalizedMime);
    const isAudioExt = Boolean(AUDIO_EXTENSION_MIME_MAP[ext]);
    const isAudioCompatibleVideo =
      typeHint === 'audio' &&
      (normalizedMime === 'video/webm' || normalizedMime === 'video/mp4');
    const type = normalizedMime.startsWith('image/')
      ? 'image'
      : isAudioMime ||
          isAudioCompatibleVideo ||
          (isAudioExt && (typeHint === 'audio' || normalizedMime === 'application/octet-stream'))
        ? 'audio'
        : normalizedMime.startsWith('video/')
          ? 'video'
          : 'document';
    const storedMimeType = isAudioCompatibleVideo
      ? normalizedMime.replace(/^video\//, 'audio/')
      : normalizedMime;

    const doc = await Upload.create({
      owner: req.user._id,
      name: rawName || 'attachment',
      mimeType: storedMimeType,
      sizeBytes: buffer.length,
      sizeLabel: formatSizeLabel(buffer.length),
      type,
      data: buffer,
    });

    const uploadPayload = {
      id: String(doc._id),
      name: doc.name,
      mimeType: doc.mimeType,
      size: doc.sizeLabel,
      type: doc.type,
      url: `/uploads/${doc._id}`,
    };

    return sendResponse(res, 201, 'File uploaded to database.', {
      ...uploadPayload,
      upload: uploadPayload,
    });
  } catch (err) {
    return next(err);
  }
};

const parseByteRange = (rangeHeader, totalLength) => {
  const match = String(rangeHeader || '').trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return { error: true };

  const rawStart = match[1];
  const rawEnd = match[2];
  if (!rawStart && !rawEnd) return { error: true };

  let start;
  let end;
  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { error: true };
    start = Math.max(0, totalLength - suffixLength);
    end = totalLength - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalLength - 1;
  }

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    start >= totalLength
  ) {
    return { error: true };
  }

  return {
    error: false,
    start,
    end: Math.min(end, totalLength - 1),
  };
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
    const responseMime = isUnsafeInline
      ? 'application/octet-stream'
      : RESPONSE_AUDIO_MIME_ALIASES[baseMime] || baseMime || 'application/octet-stream';

    const buffer = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data || '');
    const totalLength = buffer.length;

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', responseMime);
    res.setHeader(
      'Content-Disposition',
      `${isUnsafeInline ? 'attachment' : 'inline'}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`
    );

    const rangeHeader = req.headers?.range;
    if (rangeHeader) {
      if (totalLength === 0) {
        res.setHeader('Content-Range', 'bytes */0');
        return res.status(416).end();
      }
      const parsed = parseByteRange(rangeHeader, totalLength);
      if (parsed.error) {
        res.setHeader('Content-Range', `bytes */${totalLength}`);
        return res.status(416).end();
      }

      const chunk = buffer.subarray(parsed.start, parsed.end + 1);
      res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${totalLength}`);
      res.setHeader('Content-Length', String(chunk.length));
      if (req.method === 'HEAD') {
        return res.status(206).end();
      }
      return res.status(206).send(chunk);
    }

    res.setHeader('Content-Length', String(totalLength));
    if (req.method === 'HEAD') {
      return res.status(200).end();
    }
    return res.status(200).send(buffer);
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  createUpload,
  getUploadById,
};
