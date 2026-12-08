/**
 * Honest transfer feedback. The download gauge is scaled against the
 * server's Content-Length (null when the edge strips it, in which case the
 * UI shows bytes instead of a fake percentage), and upload failures
 * surface the server's message with plain-word fallbacks for 429/413.
 */

/** 0-99 while in flight (completion sets 100 explicitly), or null if unknown. */
export function downloadProgressPercent(receivedBytes: number, totalBytes: number | null): number | null {
  if (totalBytes === null || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    return null;
  }
  if (receivedBytes <= 0) {
    return 0;
  }
  return Math.min(99, Math.floor((receivedBytes / totalBytes) * 100));
}

export function mapUploadError(status: number, serverMessage: string | null): string {
  if (status === 429) {
    return 'Too many uploads from your address. Wait a few minutes and try again.';
  }
  if (status === 413) {
    return 'File too large for the server. Try a smaller file or a shorter retention.';
  }
  if (serverMessage && serverMessage.trim()) {
    return serverMessage;
  }
  return `Upload failed (HTTP ${status}).`;
}

/** Best-effort read of a JSON { error } body from a failed fetch. */
export async function readErrorMessage(response: Response): Promise<string | null> {
  try {
    const data = (await response.json()) as { error?: unknown };
    return typeof data?.error === 'string' ? data.error : null;
  } catch {
    return null;
  }
}

/** Folders above this get a heads-up: zipping happens in memory first. */
export const FOLDER_MEMORY_HINT_BYTES = 50 * 1024 * 1024;

export function shouldWarnFolderMemory(totalBytes: number): boolean {
  return Number.isFinite(totalBytes) && totalBytes > FOLDER_MEMORY_HINT_BYTES;
}

/** Best-effort read of a byte total from response headers. */
export function readContentLength(response: Response): number | null {
  const raw = response.headers.get('Content-Length');
  if (!raw) {
    return null;
  }
  const total = parseInt(raw, 10);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * True when an error came from AES-GCM authentication / RFC 8188 integrity
 * failure (e.g. wrong passphrase or tampered ciphertext). WebCrypto rejects
 * with a DOMException whose `name` is 'OperationError' and whose `message`
 * typically does NOT contain 'OperationError', so checking `name` is essential.
 */
export function isCryptoAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: unknown; message?: unknown };
  if (err.name === 'OperationError') {
    return true;
  }
  if (typeof err.message === 'string') {
    return (
      err.message.includes('OperationError') ||
      err.message.includes('salt mismatch') ||
      err.message.includes('delimiter')
    );
  }
  return false;
}

/**
 * Options for window.showSaveFilePicker(). Deliberately omits `types` because
 * wildcard extensions like `.*` are invalid per the File System Access API
 * spec (Chromium throws TypeError) and arbitrary encrypted uploads can carry
 * any extension or none at all.
 */
export function buildSavePickerOptions(sanitizedFilename: string): { suggestedName: string } {
  return { suggestedName: sanitizedFilename };
}

/**
 * Pull-based ReadableStream that wraps multipart form fields and an async
 * iterable of encrypted file chunks. Using pull() instead of start() applies
 * genuine network backpressure (keeping RAM at ~1 chunk) and stops encryption
 * immediately when the request is aborted/cancelled.
 */
export function createMultipartUploadStream(
  fields: Array<[string, string]>,
  fileChunks: AsyncIterable<Uint8Array>,
  filename: string,
  boundary: string,
  onDone?: () => void
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();

  async function* parts(): AsyncGenerator<Uint8Array, void, unknown> {
    for (const [name, value] of fields) {
      yield encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      );
    }
    yield encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    for await (const chunk of fileChunks) {
      yield chunk;
    }
    yield encoder.encode(`\r\n--${boundary}--\r\n`);
  }

  const iterator = parts();
  let finished = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next();
        if (result.done || !result.value) {
          finished = true;
          onDone?.();
          controller.close();
        } else {
          controller.enqueue(result.value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      if (!finished) {
        finished = true;
        try {
          await iterator.return?.();
        } catch {
          // Ignore teardown errors on cancellation
        }
      }
    },
  });
}

/**
 * Drain a ReadableStream into a single Uint8Array up to maxBytes. Returns null
 * if the stream exceeds maxBytes or errors (cancelling the reader cleanly).
 */
export async function bufferStreamWithCap(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}
