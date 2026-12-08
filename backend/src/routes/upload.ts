import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { mkdirSync, promises as fsp } from 'fs';
import { join } from 'path';
import { config } from '../config/config';
import { UploadResponse } from '../types';
import { getFileManager } from '../services/fileManagerService';
import { parseAllowedIps } from '../utils/ipAllowlist';

import { createLogger } from '../utils/logger';

const log = createLogger('routes/upload');

const router = Router();

class UploadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadValidationError';
  }
}

export type ParseIntResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

export type ParseOptionalIntResult =
  | { ok: true; value: number | undefined }
  | { ok: false; error: string };

/**
 * Strictly parse retentionHours from multipart form input. Rejects NaN,
 * floats, trailing garbage ("24abc"), zero, negatives, and values above max.
 */
export function parseRetentionHours(
  raw: unknown,
  defaultHours: number,
  maxHours: number
): ParseIntResult {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: Math.min(defaultHours, maxHours) };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    return { ok: false, error: `retentionHours must be a positive integer between 1 and ${maxHours}` };
  }
  const hours = Number(text);
  if (!Number.isSafeInteger(hours) || hours < 1) {
    return { ok: false, error: `retentionHours must be a positive integer between 1 and ${maxHours}` };
  }
  if (hours > maxHours) {
    return { ok: false, error: `Retention period cannot exceed ${maxHours} hours` };
  }
  return { ok: true, value: hours };
}

/**
 * Strictly parse optional maxDownloads (1..1000).
 */
export function parseMaxDownloads(raw: unknown): ParseOptionalIntResult {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: undefined };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    return { ok: false, error: 'maxDownloads must be a positive integer between 1 and 1000' };
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > 1000) {
    return { ok: false, error: 'maxDownloads must be a positive integer between 1 and 1000' };
  }
  return { ok: true, value: n };
}

// Multer writes uploads to a tempdir on the same filesystem as the storage path
// so the subsequent rename-into-place is atomic. ${UPLOAD_DIR}/.tmp keeps both
// sides under the same mount and avoids EXDEV fallback in the common case.
const tmpDir = config.storage.local
  ? join(config.storage.local.path, '.tmp')
  : join(process.cwd(), 'uploads', '.tmp');
mkdirSync(tmpDir, { recursive: true });

const storage = multer.diskStorage({
  destination: tmpDir,
  filename: (_req, _file, cb) => {
    cb(null, `incoming-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  },
});

const safeUnlink = async (path?: string) => {
  if (!path) return;
  try { await fsp.unlink(path); } catch { /* already gone */ }
};

/**
 * Build the multer middleware per request so runtime updates to
 * config.retention.maxFileSize (via PUT /api/admin/config) take effect
 * immediately, and translate MulterError / fileFilter rejections into clean
 * 413/400 JSON responses instead of letting them bubble into the 500 handler.
 */
export function createUploadMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const allowed = config.retention.allowedExtensions;
    const singleUpload = multer({
      storage,
      limits: {
        fileSize: config.retention.maxFileSize,
        files: 1
      },
      fileFilter: (_req, file, cb) => {
        if (allowed && allowed.length > 0) {
          // NOTE: v2 web clients always upload opaque ciphertext as
          // `whirlcrypt.bin` (real filename lives inside the encrypted
          // envelope), so ALLOWED_EXTENSIONS only applies when configured
          // explicitly and must include `bin` if web uploads are expected.
          const lastDot = file.originalname.lastIndexOf('.');
          const ext = lastDot > 0 ? file.originalname.slice(lastDot + 1).toLowerCase() : '';
          if (!ext || !allowed.includes(ext)) {
            return cb(new UploadValidationError(
              ext ? `File type .${ext} not allowed` : 'File extension required'
            ));
          }
        }
        cb(null, true);
      }
    }).single('file');

    singleUpload(req, res, (err: unknown) => {
      if (!err) {
        return next();
      }
      void safeUnlink(req.file?.path);

      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'File too large' });
          return;
        }
        res.status(400).json({ error: err.message });
        return;
      }

      if (err instanceof UploadValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }

      log.error('Upload middleware error:', err);
      res.status(500).json({ error: 'Upload failed' });
    });
  };
}

/**
 * Upload and store an already-encrypted file.
 * POST /api/upload
 *
 * The client encrypts the payload with RFC 8188 in-browser; the server
 * stores opaque bytes and never sees plaintext or keys. Multer streams
 * the request body to a temp file on disk to keep memory bounded for
 * large uploads, then the storage provider renames it into place.
 */
router.post('/', createUploadMiddleware(), async (req: Request, res: Response) => {
  const tempPath = req.file?.path;
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const retentionParsed = parseRetentionHours(
      req.body.retentionHours,
      config.retention.defaultRetentionHours,
      config.retention.maxRetentionHours
    );
    if (!retentionParsed.ok) {
      await safeUnlink(tempPath);
      return res.status(400).json({ error: retentionParsed.error });
    }
    const retentionHours = retentionParsed.value;

    const maxDownloadsParsed = parseMaxDownloads(req.body.maxDownloads);
    if (!maxDownloadsParsed.ok) {
      await safeUnlink(tempPath);
      return res.status(400).json({ error: maxDownloadsParsed.error });
    }
    const maxDownloads = maxDownloadsParsed.value;

    let allowedIps: string[] | undefined;
    if (req.body.allowedIps !== undefined && String(req.body.allowedIps).trim() !== '') {
      const parsed = parseAllowedIps(req.body.allowedIps);
      if (!parsed.ok) {
        await safeUnlink(tempPath);
        return res.status(400).json({ error: parsed.error });
      }
      if (parsed.ips.length > 0) {
        allowedIps = parsed.ips;
      }
    }

    const fileManager = getFileManager();
    const metadata = await fileManager.storeFileFromPath(
      req.file.path,
      req.file.size,
      req.file.originalname,
      req.file.mimetype,
      retentionHours,
      maxDownloads,
      req.ip,                // uploaderIP for encrypted metadata
      req.headers['user-agent'], // userAgent for encrypted metadata
      allowedIps
    );

    const response: UploadResponse = {
      id: metadata.id,
      downloadUrl: `/api/download/${metadata.id}`,
      expiresAt: metadata.expiresAt.toISOString()
    };

    res.json(response);
  } catch (error) {
    // Storage threw before consuming the temp file (or did so partially) — clean it up.
    await safeUnlink(tempPath);

    log.error('Upload error:', error);

    // Logged above; clients get a generic message (multer size limits already
    // answered 413 with a safe message, filesystem/DB errors must not leak).
    res.status(500).json({ error: 'Upload failed' });
  }
});

export default router;
