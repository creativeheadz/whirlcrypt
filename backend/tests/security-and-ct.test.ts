import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import type { Request, Response } from 'express';
import { extractCspViolation, handleCSPViolation } from '../src/middleware/security';
import { CertificateTransparencyMonitor, isValidDomain } from '../src/services/CertificateTransparencyMonitor';
import { BanManager } from '../src/services/BanManager';
import { AttackLogger } from '../src/services/AttackLogger';

describe('CSP violation report parsing and handler', () => {
  it('unwraps application/csp-report payloads and Reporting API arrays', () => {
    const legacy = extractCspViolation({
      'csp-report': {
        'document-uri': 'https://whirlcrypt.co.uk/',
        'violated-directive': 'script-src',
      },
    });
    assert.equal(legacy?.['document-uri'], 'https://whirlcrypt.co.uk/');

    const reportingApi = extractCspViolation([
      {
        type: 'csp-violation',
        body: { documentURL: 'https://whirlcrypt.co.uk/', effectiveDirective: 'style-src' },
      },
    ]);
    assert.equal(reportingApi?.documentURL, 'https://whirlcrypt.co.uk/');

    assert.equal(extractCspViolation(undefined), null);
    assert.equal(extractCspViolation(null), null);
  });

  it('answers 204 without throwing when req.body is undefined or malformed', () => {
    let statusCode = 0;
    let ended = false;
    const req = { body: undefined, headers: {}, ip: '127.0.0.1' } as unknown as Request;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      end() {
        ended = true;
      },
    } as unknown as Response;

    assert.doesNotThrow(() => handleCSPViolation(req, res));
    assert.equal(statusCode, 204);
    assert.equal(ended, true);
  });
});

describe('CertificateTransparencyMonitor', () => {
  it('validates domain hostnames strictly', () => {
    assert.equal(isValidDomain('whirlcrypt.co.uk'), true);
    assert.equal(isValidDomain('sub.example-host.org'), true);
    assert.equal(isValidDomain('https://whirlcrypt.co.uk/path'), false);
    assert.equal(isValidDomain('127.0.0.1'), false);
    assert.equal(isValidDomain('bad host'), false);
    assert.equal(isValidDomain(''), false);
  });

  it('queries crt.sh once per domain (not 5x) and tracks real lastMonitoring time', async () => {
    const monitor = new CertificateTransparencyMonitor(['whirlcrypt.co.uk']);
    assert.equal(monitor.getStatistics().lastMonitoring, undefined);
    assert.throws(() => monitor.addDomain('http://evil/path'));

    let calls = 0;
    const origGet = axios.get;
    (axios as any).get = async () => {
      calls++;
      return {
        data: [
          {
            id: 123,
            name_value: 'whirlcrypt.co.uk',
            issuer_name: "Let's Encrypt",
            serial_number: '01',
            not_before: '2026-01-01T00:00:00Z',
            not_after: '2026-04-01T00:00:00Z',
          },
        ],
      };
    };

    try {
      const result = await monitor.monitorDomain('whirlcrypt.co.uk');
      assert.equal(calls, 1);
      assert.equal(result.totalFound, 1);
      assert.equal(result.newCertificates, 1);
      assert.ok(monitor.getStatistics().lastMonitoring instanceof Date);
      assert.deepEqual(monitor.getStatistics().monitoredDomainList, ['whirlcrypt.co.uk']);
    } finally {
      (axios as any).get = origGet;
    }
  });
});

describe('Admin security summary exact counts', () => {
  it('BanManager.getBanCounts runs an untruncated COUNT query (no LIMIT 50/20)', async () => {
    const bm = new BanManager();
    let sql = '';
    (bm as any).pool = {
      query: async (q: string) => {
        sql = q;
        return { rows: [{ permanent: '312', temporary: '47' }] };
      },
    };

    const counts = await bm.getBanCounts();
    assert.deepEqual(counts, { permanent: 312, temporary: 47, total: 359 });
    assert.doesNotMatch(sql, /LIMIT/i);
  });

  it('AttackLogger.getSummaryCounts uses a rolling 24-hour window', async () => {
    const queries: string[] = [];
    const fakePool = {
      query: async (q: string) => {
        queries.push(q);
        if (q.includes('GROUP BY category')) {
          return { rows: [{ category: 'wordpress', count: '90' }] };
        }
        return { rows: [{ total_attacks: '500', attacks_last_24h: '42', unique_ips: '18' }] };
      },
    } as any;

    const al = new AttackLogger(fakePool);
    const summary = await al.getSummaryCounts();

    assert.deepEqual(summary, {
      attacksLast24h: 42,
      totalAttacks: 500,
      uniqueIPs: 18,
      topCategory: { name: 'wordpress', count: 90 },
    });
    assert.match(queries[0], /INTERVAL '24 hours'/i);
    assert.doesNotMatch(queries[0], /CURRENT_DATE/i);
  });
});
