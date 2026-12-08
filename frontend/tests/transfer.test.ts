import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bufferStreamWithCap,
  buildSavePickerOptions,
  createMultipartUploadStream,
  downloadProgressPercent,
  FOLDER_MEMORY_HINT_BYTES,
  isCryptoAuthError,
  mapUploadError,
  shouldWarnFolderMemory,
} from '../src/utils/transfer';

describe('downloadProgressPercent', () => {
  it('scales received bytes against the announced total', () => {
    assert.equal(downloadProgressPercent(0, 1000), 0);
    assert.equal(downloadProgressPercent(500, 1000), 50);
    assert.equal(downloadProgressPercent(1000, 1000), 99);
  });

  it('never shows 100 before completion, even on overrun', () => {
    assert.equal(downloadProgressPercent(1200, 1000), 99);
  });

  it('returns null when the total is unknown or unusable', () => {
    assert.equal(downloadProgressPercent(500, null), null);
    assert.equal(downloadProgressPercent(500, 0), null);
    assert.equal(downloadProgressPercent(500, -3), null);
  });
});

describe('mapUploadError', () => {
  it('explains rate limiting in plain words', () => {
    assert.equal(
      mapUploadError(429, 'Too many requests'),
      'Too many uploads from your address. Wait a few minutes and try again.'
    );
  });

  it('explains oversize uploads', () => {
    assert.equal(
      mapUploadError(413, null),
      'File too large for the server. Try a smaller file or a shorter retention.'
    );
  });

  it('prefers the server message for validation failures', () => {
    assert.equal(mapUploadError(400, 'Invalid IP address or CIDR range: "x"'), 'Invalid IP address or CIDR range: "x"');
  });

  it('falls back to the status when nothing else is known', () => {
    assert.equal(mapUploadError(500, null), 'Upload failed (HTTP 500).');
    assert.equal(mapUploadError(503, 'overloaded'), 'overloaded');
  });
});

describe('shouldWarnFolderMemory', () => {
  it('warns only above the threshold', () => {
    assert.equal(shouldWarnFolderMemory(FOLDER_MEMORY_HINT_BYTES), false);
    assert.equal(shouldWarnFolderMemory(FOLDER_MEMORY_HINT_BYTES + 1), true);
    assert.equal(shouldWarnFolderMemory(0), false);
    assert.equal(shouldWarnFolderMemory(NaN), false);
  });
});

describe('isCryptoAuthError', () => {
  it('recognizes WebCrypto DOMException OperationError regardless of message text', () => {
    assert.equal(isCryptoAuthError(new DOMException('', 'OperationError')), true);
    assert.equal(
      isCryptoAuthError(new DOMException('The operation failed for an operation-specific reason', 'OperationError')),
      true
    );
  });

  it('recognizes RFC 8188 integrity failures and ignores unrelated errors', () => {
    assert.equal(isCryptoAuthError(new Error('salt mismatch')), true);
    assert.equal(isCryptoAuthError(new Error('record 0 has invalid delimiter 0xff')), true);
    assert.equal(isCryptoAuthError(new Error('HTTP 404: Not Found')), false);
    assert.equal(isCryptoAuthError(null), false);
  });
});

describe('buildSavePickerOptions', () => {
  it('omits invalid wildcard accept types and keeps suggestedName', () => {
    const opts = buildSavePickerOptions('report.pdf');
    assert.deepEqual(opts, { suggestedName: 'report.pdf' });
    assert.equal('types' in opts, false);
  });
});

describe('createMultipartUploadStream', () => {
  it('pulls chunks lazily (backpressure) and cancels the source generator cleanly', async () => {
    let produced = 0;
    let generatorClosed = false;

    async function* slowChunks(): AsyncGenerator<Uint8Array, void, unknown> {
      try {
        for (let i = 0; i < 10; i++) {
          produced++;
          yield new Uint8Array([i]);
        }
      } finally {
        generatorClosed = true;
      }
    }

    const stream = createMultipartUploadStream(
      [['retentionHours', '24']],
      slowChunks(),
      'whirlcrypt.bin',
      'test-boundary'
    );
    const reader = stream.getReader();

    // First two reads are form field + file part header; generator hasn't even started.
    const r1 = await reader.read();
    const r2 = await reader.read();
    assert.equal(r1.done, false);
    assert.equal(r2.done, false);
    assert.equal(produced, 0);

    // One more read pulls a single file chunk (not all 10).
    const r3 = await reader.read();
    assert.equal(r3.done, false);
    assert.equal(produced, 1);

    // Cancelling stops the generator immediately.
    await reader.cancel();
    assert.equal(generatorClosed, true);
    assert.equal(produced, 1);
  });

  it('produces valid multipart framing and invokes onDone at EOF', async () => {
    let doneCalled = false;
    async function* chunks() {
      yield new TextEncoder().encode('CIPHERTEXT');
    }

    const stream = createMultipartUploadStream(
      [['retentionHours', '12'], ['maxDownloads', '1']],
      chunks(),
      'whirlcrypt.bin',
      'B123',
      () => { doneCalled = true; }
    );

    const buffered = await bufferStreamWithCap(stream, 10_000);
    assert.ok(buffered);
    assert.equal(doneCalled, true);
    const text = new TextDecoder().decode(buffered);
    assert.match(text, /--B123\r\nContent-Disposition: form-data; name="retentionHours"\r\n\r\n12\r\n/);
    assert.match(text, /name="maxDownloads"\r\n\r\n1\r\n/);
    assert.match(text, /filename="whirlcrypt\.bin"\r\nContent-Type: application\/octet-stream\r\n\r\nCIPHERTEXT\r\n--B123--\r\n/);
  });
});

describe('bufferStreamWithCap', () => {
  it('returns null and cancels an open stream when input exceeds the cap', async () => {
    let cancelled = false;
    let count = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        count++;
        c.enqueue(new Uint8Array(60));
        if (count >= 5) c.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    const out = await bufferStreamWithCap(stream, 100);
    assert.equal(out, null);
    assert.equal(cancelled, true);
    assert.ok(count < 5);
  });
});
