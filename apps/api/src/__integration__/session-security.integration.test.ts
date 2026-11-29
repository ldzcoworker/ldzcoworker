// =============================================================================
// INTEGRATION — Session Security (P29-1a), real MongoDB + real HTTP app
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { getAuthConfig } from '@ai-coworker/config';
import {
  RefreshSessionModel,
  AuditLogModel,
  OrgMembershipModel,
  OrganizationModel,
} from '@ai-coworker/database';
import { connectTestDb, disconnectTestDb, clearTestDb } from '../test-utils/db.js';
import { startTestHttpServer, httpRequest, extractRefreshCookie, refreshCookieHeader, type TestHttpServer } from '../test-utils/http.js';
import {
  register,
  login,
  refreshAccessToken,
  switchOrganization,
  logoutAllSessions,
  verifyAccessToken,
} from '../services/auth.service.js';
import {
  rotateSession,
  logoutCurrentSession,
  revokeSessionFamily,
  countActiveSessions,
  inspectSession,
  verifyRefreshPayload,
} from '../services/session.service.js';
import { recordAuditEvent } from '../services/audit.service.js';

const PASSWORD = 'Password123!';
let server: TestHttpServer;
let counter = 0;

function uniqueEmail(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}-${Date.now()}@session.test`;
}

async function newUser(prefix = 'user') {
  const email = uniqueEmail(prefix);
  const result = await register({
    email,
    password: PASSWORD,
    name: 'Session Tester',
    organizationName: `Session Org ${counter}`,
  });
  const familyId = verifyRefreshPayload(result.tokens.refreshToken).sid!;
  return {
    email,
    userId: result.user.id,
    organizationId: result.organizations[0]!.id,
    accessToken: result.tokens.accessToken,
    refreshToken: result.tokens.refreshToken,
    familyId,
  };
}

async function addSecondOrg(userId: string, ownerId: string) {
  const org = await OrganizationModel.create({
    name: `Second Org ${counter}`,
    slug: `second-org-${counter}-${Date.now()}`,
    ownerId,
  });
  await OrgMembershipModel.create({
    organizationId: org._id,
    userId,
    role: 'member',
  });
  return org._id.toString();
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

describe('INTEGRATION: session security (real MongoDB)', () => {
  beforeAll(async () => {
    await connectTestDb();
    server = await startTestHttpServer();
  });

  afterAll(async () => {
    await server.close();
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  // ---------------------------------------------------------------------------
  // Persistence & rotation
  // ---------------------------------------------------------------------------

  it('login creates exactly one authoritative session', async () => {
    const user = await newUser('login');
    expect(await countActiveSessions(user.userId)).toBe(1);

    const session = await inspectSession(user.familyId);
    expect(session).toMatchObject({ currentGeneration: 0, rotationCount: 0, revoked: false });
    expect(session?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('refresh rotates the credential and invalidates the previous one', async () => {
    const user = await newUser('rotate');
    const first = await rotateSession(user.refreshToken);

    expect(first.tokens.refreshToken).not.toBe(user.refreshToken);
    expect(first.generation).toBe(1);
    const session = await inspectSession(user.familyId);
    expect(session?.currentGeneration).toBe(1);
    expect(session?.rotationCount).toBe(1);

    // Within the grace window the previous credential is a legitimate race.
    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'REFRESH_RACE'
    );

    // The *current* credential still rotates.
    const second = await rotateSession(first.tokens.refreshToken);
    expect(second.generation).toBe(2);
  });

  it('concurrent refresh yields exactly one successor; the loser never gets a token', async () => {
    const user = await newUser('concurrent');

    const results = await Promise.allSettled([
      rotateSession(user.refreshToken),
      rotateSession(user.refreshToken),
    ]);

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof rotateSession>>> =>
        r.status === 'fulfilled'
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(errorCode(rejected[0]!.reason)).toBe('REFRESH_RACE');
    expect(rejected[0]!.reason).not.toHaveProperty('tokens');

    const session = await inspectSession(user.familyId);
    expect(session?.rotationCount).toBe(1);
    expect(session?.currentGeneration).toBe(1);
  });

  it('does not classify a legitimate race as reuse', async () => {
    const user = await newUser('race-policy');
    await rotateSession(user.refreshToken);
    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'REFRESH_RACE'
    );

    const reuseAudits = await AuditLogModel.countDocuments({
      action: 'session.reuse_detected',
    });
    expect(reuseAudits).toBe(0);
    expect((await inspectSession(user.familyId))?.revoked).toBe(false);
  });

  it('confirmed reuse (outside grace) revokes the family and records an audit event', async () => {
    const user = await newUser('reuse');
    const rotated = await rotateSession(user.refreshToken);

    // Simulate the bounded grace window elapsing (no sleep).
    await RefreshSessionModel.updateOne(
      { familyId: user.familyId },
      { $set: { previousUsedAt: new Date(Date.now() - 5 * 60_000) } }
    );

    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'SESSION_REUSE_DETECTED'
    );

    expect((await inspectSession(user.familyId))?.revoked).toBe(true);
    expect(
      await AuditLogModel.countDocuments({ action: 'session.reuse_detected' })
    ).toBe(1);

    // Even the legitimate successor can no longer refresh.
    await expect(rotateSession(rotated.tokens.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'SESSION_REVOKED'
    );
  });

  it('lost-response retry inside the grace window never revokes or duplicates', async () => {
    const user = await newUser('lost-response');
    const winner = await rotateSession(user.refreshToken);

    // The client never received the response; retry with the old credential.
    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'REFRESH_RACE'
    );

    expect((await inspectSession(user.familyId))?.revoked).toBe(false);
    expect(await AuditLogModel.countDocuments({ action: 'session.reuse_detected' })).toBe(0);

    // The winner's successor remains the single valid credential.
    const next = await rotateSession(winner.tokens.refreshToken);
    expect(next.generation).toBe(2);
  });

  it('revocation after reuse is scoped to the affected family only', async () => {
    const user = await newUser('scoped-revoke');
    const second = await login(user.email, PASSWORD);
    const secondFamily = verifyRefreshPayload(second.tokens.refreshToken).sid!;

    const rotated = await rotateSession(user.refreshToken);
    await RefreshSessionModel.updateOne(
      { familyId: user.familyId },
      { $set: { previousUsedAt: new Date(Date.now() - 5 * 60_000) } }
    );
    await expect(rotateSession(user.refreshToken)).rejects.toBeInstanceOf(Error);

    expect((await inspectSession(user.familyId))?.revoked).toBe(true);
    expect((await inspectSession(secondFamily))?.revoked).toBe(false);

    // The unrelated device still rotates; the compromised family does not.
    await expect(rotateSession(rotated.tokens.refreshToken)).rejects.toBeInstanceOf(Error);
    const secondRotated = await rotateSession(second.tokens.refreshToken);
    expect(secondRotated.familyId).toBe(secondFamily);
  });

  it('an audit write failure cannot strand a created session', async () => {
    const spy = vi
      .spyOn(AuditLogModel, 'create')
      .mockImplementationOnce((() => new Promise(() => {})) as never);

    const started = Date.now();
    const user = await newUser('audit-stall');
    const elapsed = Date.now() - started;

    // AUDIT_WRITE_TIMEOUT_MS is 100 in the test environment.
    expect(elapsed).toBeLessThan(1500);
    expect(await countActiveSessions(user.userId)).toBe(1);
    await expect(rotateSession(user.refreshToken)).resolves.toBeDefined();

    spy.mockRestore();
  });

  it('audit persistence reports false instead of throwing when the write hangs', async () => {
    const spy = vi
      .spyOn(AuditLogModel, 'create')
      .mockImplementationOnce((() => new Promise(() => {})) as never);
    await expect(
      recordAuditEvent({ action: 'session.created', userId: undefined }, { timeoutMs: 20 })
    ).resolves.toBe(false);
    spy.mockRestore();
  });

  it('defines a safe outcome for a crash between rotation commit and response', async () => {
    const user = await newUser('crash');
    // Winner commits but the client "loses" the response and keeps the old cookie.
    await rotateSession(user.refreshToken);

    // Immediately after: retry receives 409 (not a second token).
    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'REFRESH_RACE'
    );

    // If the cookie is never updated, after the grace window the token is
    // treated as reuse → forced reauthentication (defined, safe).
    await RefreshSessionModel.updateOne(
      { familyId: user.familyId },
      { $set: { previousUsedAt: new Date(Date.now() - 5 * 60_000) } }
    );
    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'SESSION_REUSE_DETECTED'
    );
    expect((await inspectSession(user.familyId))?.revoked).toBe(true);
  });

  it('a revoked family cannot refresh', async () => {
    const user = await newUser('revoked');
    await revokeSessionFamily(user.familyId, 'test_revoke');

    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'SESSION_REVOKED'
    );
  });

  // ---------------------------------------------------------------------------
  // Logout semantics
  // ---------------------------------------------------------------------------

  it('logout revokes only the intended session', async () => {
    const user = await newUser('logout');
    const second = await login(user.email, PASSWORD, { ip: '10.0.0.2' });
    const secondFamily = verifyRefreshPayload(second.tokens.refreshToken).sid!;

    expect(await countActiveSessions(user.userId)).toBe(2);

    const result = await logoutCurrentSession({
      userId: user.userId,
      familyId: user.familyId,
    });
    expect(result.revoked).toBe(true);

    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'SESSION_REVOKED'
    );

    // The other device is unaffected.
    const rotated = await rotateSession(second.tokens.refreshToken);
    expect(rotated.familyId).toBe(secondFamily);
  });

  it('revoke-all invalidates every session and access token generation', async () => {
    const user = await newUser('revoke-all');
    const second = await login(user.email, PASSWORD);
    const secondFamily = verifyRefreshPayload(second.tokens.refreshToken).sid!;

    await logoutAllSessions(user.userId);

    expect(await countActiveSessions(user.userId)).toBe(0);
    for (const familyId of [user.familyId, secondFamily]) {
      expect((await inspectSession(familyId))?.revoked).toBe(true);
    }

    // Old access token is rejected because the generation changed.
    await expect(verifyAccessToken(user.accessToken)).rejects.toBeInstanceOf(Error);

    // Refresh tokens are rejected (generation mismatch or revoked).
    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy((error: unknown) => {
      const code = errorCode(error);
      return code === 'TOKEN_INVALID' || code === 'SESSION_REVOKED';
    });
  });

  // ---------------------------------------------------------------------------
  // Organization context
  // ---------------------------------------------------------------------------

  it('switching organization preserves identity and is remembered by refresh', async () => {
    const user = await newUser('org-switch');
    const secondOrgId = await addSecondOrg(user.userId, user.userId);

    const access = await switchOrganization(user.userId, secondOrgId, user.familyId);
    const payload = await verifyAccessToken(access.accessToken);
    expect(payload.orgId).toBe(secondOrgId);
    expect(payload.sid).toBe(user.familyId);

    // Refresh must keep the selected organization, not silently change it.
    const rotated = await refreshAccessToken(user.refreshToken);
    const refreshedPayload = await verifyAccessToken(rotated.accessToken);
    expect(refreshedPayload.orgId).toBe(secondOrgId);
  });

  it('removed membership cannot mint a token for that organization', async () => {
    const user = await newUser('org-removed');
    const secondOrgId = await addSecondOrg(user.userId, user.userId);
    await switchOrganization(user.userId, secondOrgId, user.familyId);

    await OrgMembershipModel.deleteOne({ userId: user.userId, organizationId: secondOrgId });

    const rotated = await refreshAccessToken(user.refreshToken);
    const payload = await verifyAccessToken(rotated.accessToken);
    expect(payload.orgId).not.toBe(secondOrgId);
    expect(payload.orgId).toBe(user.organizationId);
  });

  it('an old access token cannot reach endpoints of a removed organization', async () => {
    const email = uniqueEmail('org-access');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const access = registered.body.data.accessToken as string;
    const userId = registered.body.data.user.id as string;
    const org1 = registered.body.data.organizations[0].id as string;

    const org2 = await OrganizationModel.create({
      name: 'Org Two',
      slug: `org-two-${Date.now()}`,
      ownerId: userId,
    });
    await OrgMembershipModel.create({
      organizationId: org2._id,
      userId,
      role: 'member',
    });

    const switched = await httpRequest(server, '/api/v1/auth/switch-organization', {
      token: access,
      body: { organizationId: org2._id.toString() },
    });
    const org2Access = switched.body.data.accessToken as string;

    // Sanity: access to org2 works while the membership exists.
    const before = await httpRequest(
      server,
      `/api/v1/organizations/${org2._id.toString()}/tasks`,
      { method: 'GET', token: org2Access }
    );
    expect(before.status).toBe(200);

    await OrgMembershipModel.deleteOne({ userId, organizationId: org2._id });

    const after = await httpRequest(
      server,
      `/api/v1/organizations/${org2._id.toString()}/tasks`,
      { method: 'GET', token: org2Access }
    );
    expect([403, 404]).toContain(after.status);

    // The original organization is unaffected.
    const own = await httpRequest(
      server,
      `/api/v1/organizations/${org1}/tasks`,
      { method: 'GET', token: access }
    );
    expect(own.status).toBe(200);
  });

  it('a user without any membership cannot refresh (session revoked, 403)', async () => {
    const user = await newUser('org-none');
    await OrgMembershipModel.deleteMany({ userId: user.userId });

    await expect(rotateSession(user.refreshToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'FORBIDDEN'
    );
    expect((await inspectSession(user.familyId))?.revoked).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Legacy & failure semantics
  // ---------------------------------------------------------------------------

  it('rejects legacy stateless refresh tokens safely', async () => {
    const user = await newUser('legacy');
    const config = getAuthConfig();
    const legacyToken = jwt.sign(
      { sub: user.userId, email: user.email, gen: 0, type: 'refresh' },
      config.refreshTokenSecret as string,
      { expiresIn: '7d' }
    );

    await expect(rotateSession(legacyToken)).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === 'SESSION_LEGACY_INVALIDATED'
    );
    expect(
      await AuditLogModel.countDocuments({
        action: 'session.security_failure',
      })
    ).toBe(1);
  });

  it('a database failure does not return a false success', async () => {
    const user = await newUser('db-failure');
    const spy = vi
      .spyOn(RefreshSessionModel, 'findOneAndUpdate')
      .mockRejectedValueOnce(new Error('database unavailable'));

    await expect(rotateSession(user.refreshToken)).rejects.toThrow('database unavailable');

    spy.mockRestore();
    // No rotation happened; the original credential is still current.
    const session = await inspectSession(user.familyId);
    expect(session?.rotationCount).toBe(0);
    expect(session?.currentGeneration).toBe(0);
  });

  it('stores no plaintext credential and audits contain no secrets', async () => {
    const user = await newUser('secrets');
    const rotated = await rotateSession(user.refreshToken);
    await RefreshSessionModel.updateOne(
      { familyId: user.familyId },
      { $set: { previousUsedAt: new Date(Date.now() - 5 * 60_000) } }
    );
    await rotateSession(user.refreshToken).catch(() => undefined);

    const doc = await RefreshSessionModel.findOne({ familyId: user.familyId });
    expect(doc).not.toBeNull();

    // The raw document stores only hashes...
    expect(doc!.currentTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(doc!.currentTokenHash).not.toBe(user.refreshToken);
    expect(doc!.currentTokenHash).not.toBe(rotated.tokens.refreshToken);
    expect(JSON.stringify(doc!.toObject())).not.toContain(user.refreshToken);

    // ...and they never serialize out of the model.
    const serialized = JSON.stringify(doc!.toJSON());
    expect(serialized).not.toContain('currentTokenHash');
    expect(serialized).not.toContain('previousTokenHash');

    const audits = await AuditLogModel.find({ userId: user.userId }).lean();
    const auditJson = JSON.stringify(audits);
    expect(auditJson).not.toContain(user.refreshToken);
    expect(auditJson).not.toContain(rotated.tokens.refreshToken);
    for (const audit of audits) {
      const metadata = (audit.metadata ?? {}) as Record<string, unknown>;
      expect(Object.keys(metadata)).not.toContain('token');
      expect(Object.keys(metadata)).not.toContain('refreshToken');
    }
  });

  // ---------------------------------------------------------------------------
  // HTTP contract: cookies, Origin, error codes
  // ---------------------------------------------------------------------------

  it('register returns no refresh token in the body and sets a hardened cookie', async () => {
    const email = uniqueEmail('http-register');
    const result = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });

    expect(result.status).toBe(201);
    expect(result.body.data.accessToken).toBeTruthy();
    expect(result.body.data.refreshToken).toBeUndefined();

    const cookie = refreshCookieHeader(result.setCookie);
    expect(cookie).toBeDefined();
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/api/v1/auth');
  });

  it('rejects refresh without Origin and with a foreign Origin', async () => {
    const email = uniqueEmail('http-origin');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const cookie = extractRefreshCookie(registered.setCookie)!;

    const missing = await httpRequest(server, '/api/v1/auth/refresh', {
      cookie,
      origin: null,
    });
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('ORIGIN_FORBIDDEN');

    const foreign = await httpRequest(server, '/api/v1/auth/refresh', {
      cookie,
      origin: 'https://evil.example.com',
    });
    expect(foreign.status).toBe(403);

    const lookalike = await httpRequest(server, '/api/v1/auth/refresh', {
      cookie,
      origin: 'https://app.example.com.evil.tld',
    });
    expect(lookalike.status).toBe(403);
  });

  it('rotates over HTTP and one concurrent loser receives 409', async () => {
    const email = uniqueEmail('http-race');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const cookie = extractRefreshCookie(registered.setCookie)!;

    const [a, b] = await Promise.all([
      httpRequest(server, '/api/v1/auth/refresh', { cookie }),
      httpRequest(server, '/api/v1/auth/refresh', { cookie }),
    ]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    expect(winner.body.data.refreshToken).toBeUndefined();
    expect(extractRefreshCookie(winner.setCookie)).toBeTruthy();
  });

  it('logout revokes the current session cookie and no other sessions', async () => {
    const email = uniqueEmail('http-logout');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const access = registered.body.data.accessToken as string;
    const cookie = extractRefreshCookie(registered.setCookie)!;

    const loggedOut = await httpRequest(server, '/api/v1/auth/logout', {
      token: access,
      cookie,
    });
    expect(loggedOut.status).toBe(200);

    const refreshAfter = await httpRequest(server, '/api/v1/auth/refresh', { cookie });
    expect(refreshAfter.status).toBe(401);
    expect(['SESSION_REVOKED', 'SESSION_UNKNOWN']).toContain(refreshAfter.body.error.code);
  });

  it('revoke-all over HTTP invalidates the refresh cookie', async () => {
    const email = uniqueEmail('http-revoke-all');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const access = registered.body.data.accessToken as string;
    const cookie = extractRefreshCookie(registered.setCookie)!;

    const revoked = await httpRequest(server, '/api/v1/auth/sessions/revoke-all', {
      token: access,
      cookie,
    });
    expect(revoked.status).toBe(200);

    const refreshAfter = await httpRequest(server, '/api/v1/auth/refresh', { cookie });
    expect(refreshAfter.status).toBe(401);
  });

  it('logout-current-session keeps the access token valid until expiry (documented)', async () => {
    const email = uniqueEmail('access-after-logout');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const access = registered.body.data.accessToken as string;
    const cookie = extractRefreshCookie(registered.setCookie)!;

    await httpRequest(server, '/api/v1/auth/logout', { token: access, cookie });

    // Documented limitation: the stateless access token is not revoked by a
    // single-session logout; it dies at expiry (15 m). Revoke-all is immediate.
    const me = await httpRequest(server, '/api/v1/auth/me', {
      method: 'GET',
      token: access,
      origin: null,
    });
    expect(me.status).toBe(200);

    const refresh = await httpRequest(server, '/api/v1/auth/refresh', { cookie });
    expect(refresh.status).toBe(401);
  });

  it('revoke-all invalidates the access token immediately', async () => {
    const email = uniqueEmail('access-after-revoke-all');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const access = registered.body.data.accessToken as string;

    await httpRequest(server, '/api/v1/auth/sessions/revoke-all', { token: access });

    const me = await httpRequest(server, '/api/v1/auth/me', {
      method: 'GET',
      token: access,
      origin: null,
    });
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('TOKEN_INVALID');
  });

  it('password change invalidates the access token immediately', async () => {
    const email = uniqueEmail('access-after-password');
    const registered = await httpRequest(server, '/api/v1/auth/register', {
      body: { email, password: PASSWORD, name: 'HTTP', organizationName: 'HTTP Org' },
    });
    const access = registered.body.data.accessToken as string;

    const changed = await httpRequest(server, '/api/v1/auth/change-password', {
      token: access,
      body: { currentPassword: PASSWORD, newPassword: 'NewPassword123!' },
    });
    expect(changed.status).toBe(200);

    const me = await httpRequest(server, '/api/v1/auth/me', {
      method: 'GET',
      token: access,
      origin: null,
    });
    expect(me.status).toBe(401);
  });

  it('an invalid refresh cookie returns 401, never a token', async () => {
    const result = await httpRequest(server, '/api/v1/auth/refresh', {
      cookie: 'refreshToken=not-a-jwt',
    });
    expect(result.status).toBe(401);
    expect(result.body.data).toBeUndefined();
    expect(result.body.error.code).toBe('TOKEN_INVALID');
  });
});
