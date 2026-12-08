import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { AuthMiddleware } from '../src/auth/middleware';
import { JWTManager } from '../src/auth/jwt';
import { AdminUserRepository, AdminSessionRepository, type AdminUser, type AdminSession } from '../src/database/models/AdminUser';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';

function makeUser(): AdminUser {
  return {
    id: USER_ID,
    username: 'admin',
    email: 'admin@example.com',
    passwordHash: 'hash',
    mfaEnabled: false,
    isActive: true,
    failedLoginAttempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeExpiringToken(sessionId: string): string {
  const secret = (JWTManager as any).JWT_SECRET as string;
  return jwt.sign(
    {
      userId: USER_ID,
      username: 'admin',
      email: 'admin@example.com',
      mfaVerified: true,
      sessionId,
    },
    secret,
    { expiresIn: '10m', issuer: 'whirlcrypt', audience: 'whirlcrypt-admin' }
  );
}

function makeRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  return { res, headers, getStatus: () => statusCode, getBody: () => body };
}

describe('Admin token refresh & session rotation', () => {
  it('persists rotated token_hash in admin_sessions before emitting X-New-Token', async () => {
    const token = makeExpiringToken(SESSION_ID);
    const initialHash = JWTManager.generateTokenHash(token);

    const session: AdminSession = {
      id: SESSION_ID,
      userId: USER_ID,
      tokenHash: initialHash,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      createdAt: new Date(),
    };

    const origSessionRepo = (AuthMiddleware as any).sessionRepo;
    const origUserRepo = (AuthMiddleware as any).userRepo;
    const origAuditRepo = (AuthMiddleware as any).auditRepo;

    const rotations: Array<{ id: string; hash: string; expiresAt: Date }> = [];
    (AuthMiddleware as any).sessionRepo = {
      findByTokenHash: async (h: string) => (h === session.tokenHash ? session : null),
      findById: async (id: string) => (id === session.id ? session : null),
      rotateSessionToken: async (id: string, hash: string, expiresAt: Date) => {
        rotations.push({ id, hash, expiresAt });
        session.tokenHash = hash;
        session.expiresAt = expiresAt;
        return session;
      },
    };
    (AuthMiddleware as any).userRepo = { findById: async () => makeUser() };
    (AuthMiddleware as any).auditRepo = { logAction: async () => ({}) };

    try {
      const { res, headers, getStatus } = makeRes();
      let nextCalled = false;
      const req = {
        headers: { authorization: `Bearer ${token}` },
        ip: '127.0.0.1',
        method: 'GET',
        path: '/stats',
      } as unknown as Request;

      await AuthMiddleware.requireAuth(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
      assert.equal(getStatus(), 200);
      assert.equal(rotations.length, 1);
      assert.equal(rotations[0].id, SESSION_ID);
      const newToken = headers['x-new-token'];
      assert.ok(newToken);
      assert.equal(rotations[0].hash, JWTManager.generateTokenHash(newToken));

      // Subsequent request with the rotated token must authenticate cleanly.
      const res2 = makeRes();
      let next2 = false;
      const req2 = {
        headers: { authorization: `Bearer ${newToken}` },
        ip: '127.0.0.1',
        method: 'GET',
        path: '/stats',
      } as unknown as Request;
      await AuthMiddleware.requireAuth(req2, res2.res, () => {
        next2 = true;
      });
      assert.equal(next2, true);
      assert.equal(res2.getStatus(), 200);

      // Parallel in-flight request still carrying the pre-rotation token for
      // the same sessionId must also succeed (no spurious 401 race).
      const res3 = makeRes();
      let next3 = false;
      const req3 = {
        headers: { authorization: `Bearer ${token}` },
        ip: '127.0.0.1',
        method: 'GET',
        path: '/config',
      } as unknown as Request;
      await AuthMiddleware.requireAuth(req3, res3.res, () => {
        next3 = true;
      });
      assert.equal(next3, true);
      assert.equal(res3.getStatus(), 200);
    } finally {
      (AuthMiddleware as any).sessionRepo = origSessionRepo;
      (AuthMiddleware as any).userRepo = origUserRepo;
      (AuthMiddleware as any).auditRepo = origAuditRepo;
    }
  });

  it('does not emit X-New-Token when session rotation fails', async () => {
    const token = makeExpiringToken(SESSION_ID);
    const session: AdminSession = {
      id: SESSION_ID,
      userId: USER_ID,
      tokenHash: JWTManager.generateTokenHash(token),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      createdAt: new Date(),
    };

    const origSessionRepo = (AuthMiddleware as any).sessionRepo;
    const origUserRepo = (AuthMiddleware as any).userRepo;
    const origAuditRepo = (AuthMiddleware as any).auditRepo;

    (AuthMiddleware as any).sessionRepo = {
      findByTokenHash: async () => session,
      findById: async () => session,
      rotateSessionToken: async () => null,
    };
    (AuthMiddleware as any).userRepo = { findById: async () => makeUser() };
    (AuthMiddleware as any).auditRepo = { logAction: async () => ({}) };

    try {
      const { res, headers } = makeRes();
      let nextCalled = false;
      const req = {
        headers: { authorization: `Bearer ${token}` },
        ip: '127.0.0.1',
      } as unknown as Request;

      await AuthMiddleware.requireAuth(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
      assert.equal(headers['x-new-token'], undefined);
    } finally {
      (AuthMiddleware as any).sessionRepo = origSessionRepo;
      (AuthMiddleware as any).userRepo = origUserRepo;
      (AuthMiddleware as any).auditRepo = origAuditRepo;
    }
  });
});

describe('AdminUserRepository & AdminSessionRepository SQL behavior', () => {
  it('clears locked_until to NULL when lockedUntil: null is passed to updateUser', async () => {
    const repo = new AdminUserRepository();
    const seen: { sql: string; params: unknown[] }[] = [];
    (repo as any).pool = {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        return { rows: [] };
      },
    };

    await repo.updateUser(USER_ID, { failedLoginAttempts: 0, lockedUntil: null });

    assert.equal(seen.length, 1);
    assert.match(seen[0].sql, /locked_until\s*=\s*\$\d+/);
    assert.deepEqual(seen[0].params, [0, null, USER_ID]);
  });

  it('stores explicit session id in createSession when provided', async () => {
    const repo = new AdminSessionRepository();
    const seen: { sql: string; params: unknown[] }[] = [];
    (repo as any).pool = {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        return {
          rows: [{
            id: SESSION_ID,
            user_id: USER_ID,
            token_hash: 'abc',
            ip_address: '127.0.0.1',
            user_agent: 'test',
            expires_at: new Date(),
            created_at: new Date(),
          }],
        };
      },
    };

    const expiresAt = new Date();
    const created = await repo.createSession({
      id: SESSION_ID,
      userId: USER_ID,
      tokenHash: 'abc',
      ipAddress: '127.0.0.1',
      userAgent: 'test',
      expiresAt,
    });

    assert.equal(created.id, SESSION_ID);
    assert.match(seen[0].sql, /INSERT INTO admin_sessions \(id, user_id, token_hash/i);
    assert.equal(seen[0].params[0], SESSION_ID);
  });
});
