import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { hashBackupCode, matchBackupCodeIndex } from '../src/database/models/AdminUser';
import { isChallengeConsumed, markChallengeConsumed } from '../src/routes/admin-auth';
import { AuthMiddleware } from '../src/auth/middleware';
import { BanManager } from '../src/services/BanManager';
import { AttackDetectionMiddleware } from '../src/middleware/attackDetection';

describe('MFA backup code hashing & constant-time verification', () => {
  it('matches hashed and legacy plaintext backup codes case-insensitively', () => {
    const h1 = hashBackupCode('ABCD1234');
    assert.match(h1, /^sha256:[0-9a-f]{64}$/);

    const stored = [h1, 'LEGACY99'];
    assert.equal(matchBackupCodeIndex(stored, 'abcd1234'), 0);
    assert.equal(matchBackupCodeIndex(stored, '  ABCD1234  '), 0);
    assert.equal(matchBackupCodeIndex(stored, 'legacy99'), 1);
    assert.equal(matchBackupCodeIndex(stored, 'WRONG000'), -1);
    assert.equal(matchBackupCodeIndex(stored, ''), -1);
  });
});

describe('Single-use MFA challenge tracking', () => {
  it('marks a challengeId as consumed and expires it after TTL', () => {
    const id = 'challenge-test-1';
    const t0 = 1_000_000;
    assert.equal(isChallengeConsumed(id, t0), false);
    markChallengeConsumed(id, t0);
    assert.equal(isChallengeConsumed(id, t0 + 1000), true);
    // Past 5-minute TTL
    assert.equal(isChallengeConsumed(id, t0 + 6 * 60 * 1000), false);
  });
});

describe('AuthMiddleware.authRateLimit', () => {
  it('caps map size under IP spraying and still enforces per-IP limits', () => {
    const limiter = AuthMiddleware.authRateLimit(2, 60_000, 3);
    const run = (ip: string): number => {
      let status = 200;
      const req = { ip } as Request;
      const res = {
        status(code: number) {
          status = code;
          return this;
        },
        json() {
          return this;
        },
      } as unknown as Response;
      limiter(req, res, () => {});
      return status;
    };

    assert.equal(run('198.51.100.1'), 200);
    assert.equal(run('198.51.100.1'), 200);
    assert.equal(run('198.51.100.1'), 429);

    // Spraying 10 unique IPs should not throw or leak memory past maxEntries=3
    for (let i = 10; i < 20; i++) {
      assert.equal(run(`198.51.100.${i}`), 200);
    }
  });
});

describe('BanManager TTL cache', () => {
  it('caches isBanned lookups and invalidates on unbanIP', async () => {
    const bm = new BanManager();
    let queries = 0;
    let bannedInDb = true;
    (bm as any).pool = {
      query: async (sql: string) => {
        queries++;
        if (sql.includes('UPDATE banned_ips')) {
          bannedInDb = false;
          return { rowCount: 1, rows: [] };
        }
        return { rows: bannedInDb ? [{ '?column?': 1 }] : [] };
      },
    };

    assert.equal(await bm.isBanned('203.0.113.55'), true);
    assert.equal(await bm.isBanned('203.0.113.55'), true);
    assert.equal(queries, 1, 'second lookup should be served from TTL cache');

    assert.equal(await bm.unbanIP('203.0.113.55'), true);
    assert.equal(await bm.isBanned('203.0.113.55'), false);
    assert.equal(queries, 3, 'unbanIP must evict cached ban immediately');
  });
});

describe('AttackDetectionMiddleware.analyzeRequest', () => {
  it('does not ban legitimate HTTP clients or uptime monitors', () => {
    for (const ua of ['curl/7.88.1', 'Wget/1.21.4', 'python-requests/2.31.0', 'Uptime-Kuma-Bot/1.0']) {
      assert.equal(
        AttackDetectionMiddleware.analyzeRequest('203.0.113.9', ua, '/', 'GET'),
        null,
        `expected ${ua} to be allowed`
      );
    }
  });

  it('still flags offensive scanners and WordPress probes', () => {
    const scanner = AttackDetectionMiddleware.analyzeRequest('203.0.113.9', 'sqlmap/1.7', '/', 'GET');
    assert.equal(scanner?.attackType, 'permanent_ban');
    assert.equal(scanner?.category, 'scanner');

    const wp = AttackDetectionMiddleware.analyzeRequest('203.0.113.9', 'Mozilla/5.0', '/wp-admin/install.php', 'GET');
    assert.equal(wp?.attackType, 'permanent_ban');
    assert.equal(wp?.category, 'wordpress');
  });
});
