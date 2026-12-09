const path = require('node:path');
const config = require('../config/env');
const { AppError } = require('../utils/apiResponse');

const MAGIC_VALIDATORS = {
  '.xlsx': (buf) => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04,
  '.docx': (buf) => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04,
  '.pdf': (buf) => buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF',
  '.png': (buf) =>
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47,
  '.jpg': (buf) => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  '.jpeg': (buf) => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  '.csv': (buf) => {
    if (buf.length === 0) return false;
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    // Reject binary files (NUL bytes or ZIP/PDF/PNG magic headers disguised as .csv)
    if (sample.includes(0x00)) return false;
    if (sample.length >= 4 && sample[0] === 0x50 && sample[1] === 0x4b && sample[2] === 0x03 && sample[3] === 0x04) {
      return false;
    }
    return true;
  }
};

function sanitizeFilename(raw) {
  const base = path.basename(String(raw || 'upload').replace(/\\/g, '/'));
  return base.replace(/[^\w.\- ()]/g, '_').slice(0, 200) || 'upload';
}

function extractBoundary(contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return match ? match[1] || match[2] : null;
}

function parseMultipartBody(rawBuffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  const fields = {};
  const files = [];

  let cursor = rawBuffer.indexOf(delimiter);
  while (cursor !== -1) {
    cursor += delimiter.length;
    if (rawBuffer[cursor] === 0x2d && rawBuffer[cursor + 1] === 0x2d) {
      break; // closing --boundary--
    }
    if (rawBuffer[cursor] === 0x0d && rawBuffer[cursor + 1] === 0x0a) {
      cursor += 2;
    }

    const nextBoundary = rawBuffer.indexOf(delimiter, cursor);
    if (nextBoundary === -1) break;

    const part = rawBuffer.subarray(cursor, nextBoundary);
    const headerEnd = part.indexOf(headerSep);
    if (headerEnd !== -1) {
      const headerText = part.subarray(0, headerEnd).toString('utf8');
      let bodyBuf = part.subarray(headerEnd + 4);
      if (bodyBuf.length >= 2 && bodyBuf[bodyBuf.length - 2] === 0x0d && bodyBuf[bodyBuf.length - 1] === 0x0a) {
        bodyBuf = bodyBuf.subarray(0, bodyBuf.length - 2);
      }

      const dispMatch = headerText.match(/content-disposition:\s*form-data;([^\r\n]+)/i);
      if (dispMatch) {
        const nameMatch = dispMatch[1].match(/\bname="([^"]+)"/i);
        const fileMatch = dispMatch[1].match(/\bfilename="([^"]*)"/i);
        const mimeMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);
        const fieldName = nameMatch ? nameMatch[1] : null;

        if (fieldName && fileMatch) {
          const originalName = sanitizeFilename(fileMatch[1]);
          if (originalName && bodyBuf.length > 0) {
            files.push({
              fieldName,
              originalName,
              extension: path.extname(originalName).toLowerCase(),
              mimeType: mimeMatch ? mimeMatch[1].trim().toLowerCase() : 'application/octet-stream',
              size: bodyBuf.length,
              buffer: Buffer.from(bodyBuf)
            });
          }
        } else if (fieldName) {
          fields[fieldName] = bodyBuf.toString('utf8');
        }
      }
    }

    cursor = nextBoundary;
  }

  return { fields, files };
}

/**
 * Middleware factory for bounded multipart/form-data file uploads with extension + magic-byte checks.
 */
function createMultipartUpload({
  allowedExtensions = ['.csv', '.xlsx'],
  maxBytes = config.uploads.maxBytes,
  maxFiles = 1,
  required = true
} = {}) {
  const allowedSet = new Set(allowedExtensions.map((ext) => ext.toLowerCase()));
  const totalCap = maxBytes * maxFiles + 128 * 1024;

  return (req, _res, next) => {
    const contentType = req.get('content-type') || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return next(new AppError(400, 'INVALID_CONTENT_TYPE', 'Request must use multipart/form-data.'));
    }
    const boundary = extractBoundary(contentType);
    if (!boundary) {
      return next(new AppError(400, 'INVALID_MULTIPART', 'Missing multipart boundary header.'));
    }

    const chunks = [];
    let totalBytes = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      totalBytes += chunk.length;
      if (totalBytes > totalCap) {
        failed = true;
        req.pause();
        return next(
          new AppError(
            413,
            'FILE_TOO_LARGE',
            `Uploaded payload exceeds the maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`
          )
        );
      }
      chunks.push(chunk);
    });

    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        next(err);
      }
    });

    req.on('end', () => {
      if (failed) return;
      try {
        const rawBuffer = Buffer.concat(chunks);
        const { fields, files } = parseMultipartBody(rawBuffer, boundary);

        if (files.length === 0 && required) {
          return next(new AppError(422, 'FILE_REQUIRED', 'Please attach a non-empty file to upload.'));
        }
        if (files.length > maxFiles) {
          return next(new AppError(422, 'TOO_MANY_FILES', `At most ${maxFiles} file(s) may be uploaded at once.`));
        }

        for (const file of files) {
          if (file.size > maxBytes) {
            return next(
              new AppError(
                413,
                'FILE_TOO_LARGE',
                `File "${file.originalName}" exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`
              )
            );
          }
          if (!allowedSet.has(file.extension)) {
            return next(
              new AppError(
                422,
                'UNSUPPORTED_FILE_TYPE',
                `File "${file.originalName}" is not supported. Allowed types: ${[...allowedSet].join(', ')}.`
              )
            );
          }
          const validator = MAGIC_VALIDATORS[file.extension];
          if (validator && !validator(file.buffer)) {
            return next(
              new AppError(
                422,
                'INVALID_FILE_SIGNATURE',
                `File "${file.originalName}" failed file-format signature validation for ${file.extension}.`
              )
            );
          }
        }

        req.body = { ...(req.body || {}), ...fields };
        req.uploadedFiles = files;
        req.uploadedFile = files[0] || null;
        return next();
      } catch (err) {
        return next(err);
      }
    });
  };
}

module.exports = {
  createMultipartUpload,
  sanitizeFilename
};
