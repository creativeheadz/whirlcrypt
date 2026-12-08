import { Router, Request, Response } from 'express';
import { pipeline } from 'stream/promises';
import { getFileManager } from '../services/fileManagerService';
import { downloadRateLimitMiddleware } from '../middleware/security';
import { isIpAllowed } from '../utils/ipAllowlist';
import { FileMetadata } from '../types';

import { createLogger } from '../utils/logger';

const log = createLogger('routes/download');

const router = Router();

/**
 * Per-upload IP allowlist gate. Files without a list are public to anyone
 * with the link; restricted files answer 404 to everyone else so blocked
 * clients cannot even tell the file exists. Call before spending any
 * download budget (max-downloads) or streaming bytes.
 */
export function isAllowedForIp(req: Request, metadata: FileMetadata): boolean {
  if (!metadata.allowedIps || metadata.allowedIps.length === 0) {
    return true;
  }
  return isIpAllowed(req.ip || '', metadata.allowedIps);
}

/**
 * True when a stream pipeline error came from the client cancelling or
 * disconnecting mid-transfer rather than a server-side read failure.
 */
export function isClientDisconnectError(err: unknown, req: Request, res: Response): boolean {
  if (req.destroyed || res.destroyed) {
    return true;
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'EPIPE';
}

/**
 * Download encrypted file
 * GET /api/download/:id
 */
router.get('/:id', downloadRateLimitMiddleware, async (req: Request, res: Response) => {
  try {
    // Express 5 types repeatable params as string[]; single-segment :id takes the first.
    const idParam = req.params.id;
    const id = Array.isArray(idParam) ? idParam[0] : idParam;
    const fileManager = getFileManager();

    // (Historically the route also parsed an `x-encryption-key` header for a
    // 0-bit "is anything there?" gate. The v2 client carries the key only in
    // the URL fragment and never transmits it — the server has no business
    // seeing it — so the gate has been removed.)

    // Check metadata + IP allowlist BEFORE spending download budget.
    const metadata = await fileManager.getMetadata(id);
    if (!metadata) {
      return res.status(404).json({ error: 'File not found or expired' });
    }

    if (!isAllowedForIp(req, metadata)) {
      log.info(`Blocked download of ${id} from non-allowlisted IP ${req.ip}`);
      return res.status(404).json({ error: 'File not found or expired' });
    }

    // Atomically verify active/unexpired/under-maxDownloads and claim one slot.
    // Prevents concurrent requests from racing past maxDownloads = 1.
    const claimed = await fileManager.claimDownload(id, req.ip, req.get('User-Agent'));
    if (!claimed) {
      return res.status(404).json({ error: 'File not found or expired' });
    }

    // Set response headers for encrypted file
    // NOTE: Don't set filename in Content-Disposition - frontend will determine it after decryption
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Type', 'application/octet-stream'); // Always binary for encrypted data
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    // For FileManagerV2 with database, stream directly from disk
    if ('getFileStream' in fileManager && typeof fileManager.getFileStream === 'function') {
      const stream = await fileManager.getFileStream(id);
      if (stream) {
        if (claimed.encryptedSize || claimed.size) {
          res.setHeader('Content-Length', (claimed.encryptedSize || claimed.size).toString());
        }

        try {
          await pipeline(stream, res);
        } catch (streamError) {
          if (isClientDisconnectError(streamError, req, res)) {
            log.debug(`Download aborted by client for ${id}`);
            return;
          }
          // Headers/bytes may already be on the wire: never fall back to
          // buffering the file or re-sending headers.
          log.error('Stream error while downloading file ID:', id, streamError);
          if (!res.headersSent) {
            res.status(500).json({ error: 'Download failed' });
          } else if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }
    }

    // Fallback: Get file data as buffer (for providers without streaming)
    const encryptedData = await fileManager.getFileData(id);
    if (!encryptedData) {
      return res.status(404).json({ error: 'File not found' });
    }

    res.setHeader('Content-Length', encryptedData.length.toString());
    res.send(encryptedData);

  } catch (error) {
    log.error('Download error for file ID:', req.params.id, error);

    if (error instanceof Error) {
      log.error('Error details:', {
        message: error.message,
        stack: error.stack,
        name: error.name
      });
    }

    if (!res.headersSent) {
      // Details are logged server-side above; clients get a generic message so
      // filesystem/DB internals never leak into API responses.
      res.status(500).json({ error: 'Download failed' });
    }
  }
});

/**
 * Get file info without downloading
 * GET /api/download/:id/info
 */
router.get('/:id/info', async (req: Request, res: Response) => {
  try {
    // Express 5 types repeatable params as string[]; single-segment :id takes the first.
    const idParam = req.params.id;
    const id = Array.isArray(idParam) ? idParam[0] : idParam;
    const fileManager = getFileManager();

    // Check if file exists and is available
    const isAvailable = await fileManager.isFileAvailable(id);
    if (!isAvailable) {
      return res.status(404).json({ error: 'File not found or expired' });
    }

    const metadata = await fileManager.getMetadata(id);
    if (!metadata) {
      return res.status(404).json({ error: 'File not found' });
    }

    if (!isAllowedForIp(req, metadata)) {
      return res.status(404).json({ error: 'File not found or expired' });
    }

    // Return safe metadata (no sensitive info)
    res.json({
      filename: metadata.filename,
      size: metadata.size,
      contentType: metadata.contentType,
      uploadDate: metadata.uploadDate,
      expiresAt: metadata.expiresAt,
      downloadCount: metadata.downloadCount
    });

  } catch (error) {
    log.error('Info error:', error);
    res.status(500).json({ error: 'Failed to get file info' });
  }
});

export default router;