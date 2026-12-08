import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import type { Request, Response } from 'express';
import { FileRepository } from '../src/database/models/File';
import { FileManagerV2 } from '../src/storage/FileManagerV2';
import { FileManager } from '../src/storage/fileManager';
import { LocalStorageProvider } from '../src/storage/providers/LocalStorageProvider';
import { isClientDisconnectError } from '../src/routes/download';

const VALID_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('FileRepository atomic claimDownload and UUID guard', () => {
  it('claims atomically with expiry and max_downloads predicates in one UPDATE', async () => {
    const repo = new FileRepository();
    const seen: { sql: string; params: unknown[] }[] = [];
    (repo as any).pool = {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        return {
          rows: [{
            id: VALID_UUID,
            filename: `encrypted_${VALID_UUID}`,
            original_size: '10',
            encrypted_size: '20',
            content_type: 'application/octet-stream',
            storage_path: 'aa/aa/blob',
            storage_provider: 'local',
            created_at: new Date(),
            expires_at: new Date(Date.now() + 3600_000),
            download_count: 1,
            max_downloads: 1,
            is_active: true,
            updated_at: new Date(),
            encrypted_metadata: null,
          }],
        };
      },
    };

    const claimed = await repo.claimDownload(VALID_UUID);
    assert.ok(claimed);
    assert.equal(claimed.downloadCount, 1);
    assert.equal(seen.length, 1);
    assert.match(seen[0].sql, /UPDATE files/i);
    assert.match(seen[0].sql, /download_count\s*<\s*max_downloads/i);
    assert.match(seen[0].sql, /expires_at\s*>\s*NOW\(\)/i);
  });

  it('rejects non-UUID ids without hitting Postgres', async () => {
    const repo = new FileRepository();
    let queried = false;
    (repo as any).pool = {
      query: async () => {
        queried = true;
        return { rows: [] };
      },
    };

    assert.equal(await repo.findById('not-a-uuid'), null);
    assert.equal(await repo.findActiveById('../etc/passwd'), null);
    assert.equal(await repo.isFileAvailable('bad-id'), false);
    assert.equal(await repo.claimDownload('bad-id'), null);
    assert.equal(queried, false);
  });

  it('getStats counts expired and exhausted files, not just is_active = FALSE', async () => {
    const repo = new FileRepository();
    let sql = '';
    (repo as any).pool = {
      query: async (q: string) => {
        sql = q;
        return {
          rows: [{
            total_files: '5',
            active_files: '3',
            expired_files: '2',
            total_size: '1024',
            total_downloads: '7',
          }],
        };
      },
    };

    const stats = await repo.getStats();
    assert.equal(stats.expiredFiles, 2);
    assert.match(sql, /expires_at\s*<=\s*NOW\(\)/i);
    assert.match(sql, /download_count\s*>=\s*max_downloads/i);
  });
});

describe('FileManagerV2 id correlation & rollback', () => {
  it('passes the same fileId to storage and DB, and rolls back storage on DB failure', async () => {
    const fm = new FileManagerV2();
    const deleted: string[] = [];
    let storedFileId = '';
    let dbFileId = '';

    (fm as any).storageManager = {
      storeFromPath: async (_src: string, _name: string, meta: { fileId: string }) => {
        storedFileId = meta.fileId;
        return `sub/${meta.fileId}-whirlcrypt.bin`;
      },
      delete: async (p: string) => {
        deleted.push(p);
      },
    };
    (fm as any).fileRepository = {
      create: async (data: { id?: string }) => {
        dbFileId = data.id || '';
        throw new Error('db down');
      },
    };

    await assert.rejects(
      () => fm.storeFileFromPath('/tmp/fake', 10, 'whirlcrypt.bin', 'application/octet-stream', 24),
      /db down/
    );

    assert.ok(storedFileId.length > 0);
    assert.equal(dbFileId, storedFileId);
    assert.deepEqual(deleted, [`sub/${storedFileId}-whirlcrypt.bin`]);
  });
});

describe('Legacy FileManager maxDownloads enforcement', () => {
  const root = join(tmpdir(), `whirlcrypt-fm-claim-${process.pid}`);
  const uploadDir = join(root, 'uploads');
  let fm: FileManager;

  before(async () => {
    await fs.mkdir(uploadDir, { recursive: true });
    fm = new FileManager(uploadDir);
  });

  after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('enforces maxDownloads = 1 via claimDownload', async () => {
    const tmpFile = join(root, 'in.bin');
    await fs.writeFile(tmpFile, Buffer.from('cipher'));
    const stored = await fm.storeFileFromPath(tmpFile, 6, 'whirlcrypt.bin', 'application/octet-stream', 24, 1);

    assert.equal(await fm.isFileAvailable(stored.id), true);
    const first = await fm.claimDownload(stored.id);
    assert.ok(first);
    assert.equal(first.downloadCount, 1);

    assert.equal(await fm.isFileAvailable(stored.id), false);
    assert.equal(await fm.claimDownload(stored.id), null);
  });
});

describe('isClientDisconnectError', () => {
  const aliveReq = { destroyed: false } as Request;
  const aliveRes = { destroyed: false } as Response;

  it('recognizes stream abort and socket reset codes', () => {
    assert.equal(isClientDisconnectError({ code: 'ERR_STREAM_PREMATURE_CLOSE' }, aliveReq, aliveRes), true);
    assert.equal(isClientDisconnectError({ code: 'ECONNRESET' }, aliveReq, aliveRes), true);
    assert.equal(isClientDisconnectError({ code: 'EPIPE' }, aliveReq, aliveRes), true);
    assert.equal(isClientDisconnectError(new Error('any'), { destroyed: true } as Request, aliveRes), true);
    assert.equal(isClientDisconnectError({ code: 'ENOENT' }, aliveReq, aliveRes), false);
  });
});

describe('LocalStorageProvider concurrent health checks & relative basePath safety', () => {
  const root = join(tmpdir(), `whirlcrypt-lsp-fixes-${process.pid}`);
  const basePath = join(root, 'uploads');

  before(async () => {
    await fs.mkdir(basePath, { recursive: true });
  });

  after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('passes 20 concurrent healthCheck() calls without .health-check unlink races', async () => {
    const provider = new LocalStorageProvider();
    await provider.initialize({ path: basePath });

    const results = await Promise.all(Array.from({ length: 20 }, () => provider.healthCheck()));
    for (const r of results) {
      assert.equal(r.status, 'healthy', r.message);
    }
    const leftovers = await fs.readdir(basePath);
    assert.deepEqual(leftovers, []);
  });

  it('does not delete the storage basePath when initialized with a relative path', async () => {
    const relBase = relative(process.cwd(), basePath);
    const provider = new LocalStorageProvider();
    await provider.initialize({ path: relBase });

    const stored = await provider.store(Buffer.from('hello'), 'whirlcrypt.bin', { fileId: VALID_UUID });
    await provider.delete(stored);

    // Base directory must still exist after deleting the last stored file.
    const stat = await fs.stat(basePath);
    assert.equal(stat.isDirectory(), true);
  });
});
