const { AppError } = require('./errorHandler');

const MAX_MULTIPART_BODY_BYTES = 6 * 1024 * 1024; // 5 MB file + multipart envelope overhead

const parseMultipartFormBuffer = (buffer, boundary) => {
  const fields = {};
  let file = null;

  const boundaryBuf = Buffer.from(`--${boundary}`);
  const headerDelimiter = Buffer.from('\r\n\r\n');
  let pos = buffer.indexOf(boundaryBuf);

  while (pos !== -1) {
    pos += boundaryBuf.length;

    // Closing boundary `--boundary--`
    if (buffer[pos] === 0x2d && buffer[pos + 1] === 0x2d) {
      break;
    }

    // Skip CRLF after boundary
    if (buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a) {
      pos += 2;
    }

    const nextBoundary = buffer.indexOf(boundaryBuf, pos);
    if (nextBoundary === -1) break;

    const part = buffer.subarray(pos, nextBoundary);
    const headerEnd = part.indexOf(headerDelimiter);
    if (headerEnd === -1) {
      pos = nextBoundary;
      continue;
    }

    const headerText = part.subarray(0, headerEnd).toString('utf8');
    // Strip trailing CRLF right before the next boundary
    let bodyEnd = part.length;
    if (bodyEnd >= 2 && part[bodyEnd - 2] === 0x0d && part[bodyEnd - 1] === 0x0a) {
      bodyEnd -= 2;
    }
    const bodyBuf = part.subarray(headerEnd + headerDelimiter.length, bodyEnd);

    const dispMatch = headerText.match(/content-disposition:\s*form-data;\s*([^\r\n]+)/i);
    if (dispMatch) {
      const disp = dispMatch[1];
      const nameMatch = disp.match(/name="([^"]+)"/i);
      const filenameMatch = disp.match(/filename="([^"]*)"/i);
      const typeMatch = headerText.match(/content-type:\s*([^\r\n;]+(?:;\s*[^\r\n]+)?)/i);

      const fieldname = nameMatch ? nameMatch[1] : 'file';
      const originalname = filenameMatch ? filenameMatch[1] : '';
      const mimetype = typeMatch ? typeMatch[1].trim() : 'application/octet-stream';

      if (filenameMatch || ['file', 'audio', 'attachment', 'media'].includes(fieldname)) {
        if (!file) {
          file = {
            fieldname,
            originalname: originalname || 'attachment',
            mimetype,
            buffer: bodyBuf,
            size: bodyBuf.length,
          };
        }
      } else {
        fields[fieldname] = bodyBuf.toString('utf8');
      }
    }

    pos = nextBoundary;
  }

  return { fields, file };
};

const parseMultipartUpload = (req, _res, next) => {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return next();
  }

  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : '';
  if (!boundary) {
    return next(new AppError('Invalid multipart/form-data boundary.', 400));
  }

  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    if (aborted) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_MULTIPART_BODY_BYTES) {
      aborted = true;
      req.pause();
      return next(new AppError('File exceeds the 5 MB upload limit.', 413));
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (aborted) return;
    try {
      const fullBuffer = Buffer.concat(chunks);
      const { fields, file } = parseMultipartFormBuffer(fullBuffer, boundary);
      req.body = { ...(req.body || {}), ...fields };
      if (file) {
        req.file = file;
      }
      return next();
    } catch {
      return next(new AppError('Failed to parse multipart upload payload.', 400));
    }
  });

  req.on('error', () => {
    if (!aborted) {
      aborted = true;
      next(new AppError('Upload stream interrupted.', 400));
    }
  });

  return undefined;
};

module.exports = {
  parseMultipartUpload,
  parseMultipartFormBuffer,
};
