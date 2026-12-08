import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { AddressInfo } from 'net';
import { config } from '../src/config/config';
import { createUploadMiddleware, parseMaxDownloads, parseRetentionHours } from '../src/routes/upload';

describe('parseRetentionHours', () => {
  it('uses default when omitted or blank', () => {
    assert.deepEqual(parseRetentionHours(undefined, 24, 168), { ok: true, value: 24 });
    assert.deepEqual(parseRetentionHours('', 24, 168), { ok: true, value: 24 });
    assert.deepEqual(parseRetentionHours('   ', 24, 168), { ok: true, value: 24 });
  });

  it('accepts valid positive integers within range', () => {
    assert.deepEqual(parseRetentionHours('1', 24, 168), { ok: true, value: 1 });
    assert.deepEqual(parseRetentionHours('48', 24, 168), { ok: true, value: 48 });
    assert.deepEqual(parseRetentionHours(168, 24, 168), { ok: true, value: 168 });
  });

  it('rejects NaN, zero, negative, float, trailing text, and over-max values', () => {
    for (const bad of ['abc', '0', '-5', '1.5', '24h', '169', 'NaN']) {
      const res = parseRetentionHours(bad, 24, 168);
      assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });
});

describe('parseMaxDownloads', () => {
  it('accepts empty/undefined and integers 1..1000', () => {
    assert.deepEqual(parseMaxDownloads(undefined), { ok: true, value: undefined });
    assert.deepEqual(parseMaxDownloads(''), { ok: true, value: undefined });
    assert.deepEqual(parseMaxDownloads('1'), { ok: true, value: 1 });
    assert.deepEqual(parseMaxDownloads('1000'), { ok: true, value: 1000 });
  });

  it('rejects out-of-range and non-integer inputs', () => {
    for (const bad of ['0', '-1', '1001', '1.5', '5x', 'abc']) {
      const res = parseMaxDownloads(bad);
      assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });
});

describe('createUploadMiddleware', () => {
  it('enforces live config.retention.maxFileSize and answers 413 JSON (not 500)', async () => {
    const prevMax = config.retention.maxFileSize;
    const prevAllowed = config.retention.allowedExtensions;
    config.retention.maxFileSize = 64;
    config.retention.allowedExtensions = undefined;

    const app = express();
    app.post('/upload', createUploadMiddleware(), (req, res) => {
      res.json({ size: req.file?.size });
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}/upload`;

      // Oversize (> 64 bytes) -> 413 JSON
      const bigForm = new FormData();
      bigForm.append('file', new Blob([new Uint8Array(200)]), 'whirlcrypt.bin');
      const r1 = await fetch(url, { method: 'POST', body: bigForm });
      assert.equal(r1.status, 413);
      const b1 = await r1.json() as { error: string };
      assert.equal(b1.error, 'File too large');

      // Raise limit at runtime -> same payload now succeeds (proving dynamic read)
      config.retention.maxFileSize = 512;
      const bigForm2 = new FormData();
      bigForm2.append('file', new Blob([new Uint8Array(200)]), 'whirlcrypt.bin');
      const r2 = await fetch(url, { method: 'POST', body: bigForm2 });
      assert.equal(r2.status, 200);
      const b2 = await r2.json() as { size: number };
      assert.equal(b2.size, 200);

      // Disallowed extension -> 400 JSON (not 500)
      config.retention.allowedExtensions = ['pdf'];
      const badExt = new FormData();
      badExt.append('file', new Blob([new Uint8Array(10)]), 'notes.txt');
      const r3 = await fetch(url, { method: 'POST', body: badExt });
      assert.equal(r3.status, 400);
      const b3 = await r3.json() as { error: string };
      assert.match(b3.error, /\.txt not allowed/);
    } finally {
      config.retention.maxFileSize = prevMax;
      config.retention.allowedExtensions = prevAllowed;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
