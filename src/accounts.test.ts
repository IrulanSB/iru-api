import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest } from './index';
import { SqliteD1 } from './test_d1';
import { TURNSTILE_VERIFY_URL, sha256Hex } from './atlas';
import {
  BUILD_LIMITS,
  PBKDF2_ITERATIONS,
  derivePasswordHash,
  generateRecoveryCode,
  generateRecoveryCodes,
  generateSessionToken,
  hashPassword,
  hashRecoveryCode,
  hashSessionToken,
  normalizeRecoveryCode,
  parseRecoveryCodes,
  validatePassword,
  validateUsername,
  verifyPassword,
} from './accounts';
import type { Env } from './core';

const MIGRATION_SQL =
  (fs.readFileSync('migrations/0001_init.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string);
const TURNSTILE_SECRET = 'test-turnstile-secret';
const DEFAULT_IP = '203.0.113.10';
const PASSWORD = 'correct horse battery';

function makeD1(): SqliteD1 {
  return new SqliteD1(MIGRATION_SQL);
}

function makeEnv(db: SqliteD1, extra: Partial<Env> = {}): Env {
  return {
    ATLAS_DB: db,
    ALLOWED_ORIGIN: '*',
    ADMIN_TOKEN: 'test-admin-token-value',
    TURNSTILE_SECRET,
    ...extra,
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://iru-api.example${path}`, init);
}

function jsonReq(
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return req(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': DEFAULT_IP, ...headers },
    body: JSON.stringify(body),
  });
}

function rawReq(
  path: string,
  method: string,
  body: string,
  headers: Record<string, string> = {},
): Request {
  return req(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': DEFAULT_IP, ...headers },
    body,
  });
}

function authHeaders(token: string, ip: string = DEFAULT_IP): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': ip };
}

function installTurnstileMock(options: { success?: (token: string) => boolean } = {}) {
  const calls: Array<{ secret: string | null; response: string | null }> = [];
  const success = options.success ?? ((token: string) => token === 'valid-token');
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === TURNSTILE_VERIFY_URL) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const secret = form.get('secret');
      const response = form.get('response');
      calls.push({ secret, response });
      return new Response(
        JSON.stringify({
          success: secret === TURNSTILE_SECRET && response !== null && success(response),
          'error-codes': [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch in account tests: ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

async function register(
  env: Env,
  overrides: Record<string, unknown> = {},
  ip: string = DEFAULT_IP,
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    jsonReq(
      '/v1/auth/register',
      'POST',
      {
        username: 'Alice_01',
        password: PASSWORD,
        displayName: 'Alice',
        turnstileToken: 'valid-token',
        ...overrides,
      },
      { 'CF-Connecting-IP': ip },
    ),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function login(
  env: Env,
  username: string,
  password: string,
  overrides: Record<string, unknown> = {},
  ip: string = DEFAULT_IP,
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    jsonReq(
      '/v1/auth/login',
      'POST',
      { username, password, turnstileToken: 'valid-token', ...overrides },
      { 'CF-Connecting-IP': ip },
    ),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function recover(
  env: Env,
  body: Record<string, unknown>,
  ip: string = DEFAULT_IP,
): Promise<{ status: number; json: any }> {
  const res = await handleRequest(
    jsonReq(
      '/v1/auth/recover',
      'POST',
      { turnstileToken: 'valid-token', ...body },
      { 'CF-Connecting-IP': ip },
    ),
    env,
  );
  return { status: res.status, json: await res.json() };
}

async function getMe(
  env: Env,
  token: string | null,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const merged: Record<string, string> = { ...headers };
  if (token !== null) merged.Authorization = `Bearer ${token}`;
  const res = await handleRequest(req('/v1/me', { headers: merged }), env);
  return { status: res.status, json: await res.json(), res };
}

async function changePassword(
  env: Env,
  token: string | null,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const merged: Record<string, string> = { 'CF-Connecting-IP': DEFAULT_IP, ...headers };
  if (token !== null) merged.Authorization = `Bearer ${token}`;
  const res = await handleRequest(
    req('/v1/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...merged },
      body: JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, json: await res.json() };
}

function userRows(db: SqliteD1): any[] {
  return db.raw.prepare('SELECT * FROM users').all();
}

function sessionRows(db: SqliteD1): any[] {
  return db.raw.prepare('SELECT * FROM sessions').all();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('account crypto + validation helpers', () => {
  it('hashes passwords with PBKDF2-SHA256 100k iterations, a 16-byte salt and verifies in constant time', async () => {
    const first = await hashPassword(PASSWORD);
    expect(first.iterations).toBe(PBKDF2_ITERATIONS);
    expect(first.iterations).toBe(100_000);
    expect(first.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, first.salt, first.hash, first.iterations)).toBe(true);
    expect(await verifyPassword('wrong password!!', first.salt, first.hash, first.iterations)).toBe(false);
    expect(await derivePasswordHash(PASSWORD, first.salt, first.iterations)).toBe(first.hash);
    const second = await hashPassword(PASSWORD);
    expect(second.salt).not.toBe(first.salt);
    expect(second.hash).not.toBe(first.hash);
    expect(await verifyPassword(PASSWORD, second.salt, second.hash, second.iterations)).toBe(true);
  });

  it('generates 10 unique readable recovery codes stored only as SHA-256 hashes', async () => {
    const { codes, records } = await generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(records).toHaveLength(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    const serialized = JSON.stringify(records);
    for (const code of codes) {
      expect(serialized).not.toContain(code);
      expect(serialized).not.toContain(normalizeRecoveryCode(code));
    }
    expect(records.every((r) => r.usedAt === null && /^[0-9a-f]{64}$/.test(r.hash))).toBe(true);
    const canonical = await hashRecoveryCode(codes[0]);
    expect(await hashRecoveryCode(codes[0].toLowerCase().replace(/-/g, ' '))).toBe(canonical);
    expect(await hashRecoveryCode(codes[1])).not.toBe(canonical);
    expect(generateRecoveryCode()).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(parseRecoveryCodes(JSON.stringify(records))).toEqual(records);
    expect(parseRecoveryCodes('not json')).toEqual([]);
  });

  it('generates 256-bit base64url session tokens and hashes them with SHA-256', async () => {
    const token = generateSessionToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateSessionToken()).not.toBe(token);
    const hash = await hashSessionToken(token);
    expect(hash).toBe(await sha256Hex(token));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('validates usernames, passwords and the recovery/display rules', () => {
    expect(validateUsername('Alice_01')).toEqual({ ok: true, username: 'alice_01' });
    expect(validateUsername('abc')).toEqual({ ok: true, username: 'abc' });
    expect(validateUsername('a'.repeat(24))).toEqual({ ok: true, username: 'a'.repeat(24) });
    expect(validateUsername('ab').ok).toBe(false);
    expect(validateUsername('a'.repeat(25)).ok).toBe(false);
    expect(validateUsername('bad name').ok).toBe(false);
    expect(validateUsername('bad-name').ok).toBe(false);
    expect(validateUsername('bad.name').ok).toBe(false);
    expect(validateUsername(42).ok).toBe(false);
    expect(validatePassword('1234567')).not.toBeNull();
    expect(validatePassword('12345678')).toBeNull();
    expect(validatePassword('a'.repeat(128))).toBeNull();
    expect(validatePassword('a'.repeat(129))).not.toBeNull();
    expect(validatePassword(null)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe('POST /v1/auth/register', () => {
  it('creates a user with hashed password, hashed recovery codes, a hashed session token and returns codes once', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { calls } = installTurnstileMock();
    const res = await register(env);
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0].secret).toBe(TURNSTILE_SECRET);
    expect(res.res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.json.ok).toBe(true);
    expect(res.json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(res.json.expiresAt)).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
    expect(res.json.user).toMatchObject({ username: 'alice_01', displayName: 'Alice' });
    expect(res.json.user.id).toMatch(/^usr_[0-9a-f]{24}$/);
    expect(res.json.recoveryCodes).toHaveLength(10);

    const users = userRows(db);
    expect(users).toHaveLength(1);
    const user = users[0];
    expect(user.username).toBe('alice_01');
    expect(user.password_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(user.password_salt).toMatch(/^[0-9a-f]{32}$/);
    expect(Number(user.pbkdf2_iterations)).toBe(100_000);
    expect(user.password_hash).not.toContain(PASSWORD);
    expect(user.disabled).toBe(0);
    expect(user.recovery_codes_json).not.toContain(res.json.recoveryCodes[0]);
    const storedCodes = parseRecoveryCodes(user.recovery_codes_json);
    expect(storedCodes).toHaveLength(10);
    expect(storedCodes.every((c) => c.usedAt === null && /^[0-9a-f]{64}$/.test(c.hash))).toBe(true);

    const sessions = sessionRows(db);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].token_hash).toBe(await sha256Hex(res.json.token));
    expect(sessions[0].token_hash).not.toBe(res.json.token);
    expect(sessions[0].revoked_at).toBeNull();
    expect(JSON.stringify(sessions)).not.toContain(res.json.token);

    const me = await getMe(env, res.json.token);
    expect(me.status).toBe(200);
    expect(me.json.user).toEqual(res.json.user);
  });

  it('defaults displayName to the canonical username', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const res = await register(env, { username: 'Bob_99', displayName: undefined });
    expect(res.status).toBe(201);
    expect(res.json.user).toMatchObject({ username: 'bob_99', displayName: 'bob_99' });
  });

  it('rejects invalid username/password/displayName with field errors and creates nothing', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const cases: Array<{ body: Record<string, unknown>; field: string }> = [
      { body: { username: 'ab' }, field: 'username' },
      { body: { username: 'a'.repeat(25) }, field: 'username' },
      { body: { username: 'bad name' }, field: 'username' },
      { body: { username: 'bad-name' }, field: 'username' },
      { body: { username: 123 }, field: 'username' },
      { body: { password: 'short7' }, field: 'password' },
      { body: { password: 'x'.repeat(129) }, field: 'password' },
      { body: { password: 12345678 }, field: 'password' },
      { body: { displayName: 'd'.repeat(61) }, field: 'displayName' },
      { body: { displayName: 42 }, field: 'displayName' },
    ];
    for (const c of cases) {
      const res = await register(env, c.body);
      expect(res.status).toBe(400);
      expect(res.json.ok).toBe(false);
      expect(res.json.error).toBe('invalid_registration');
      expect(res.json.fieldErrors[c.field]).toBeTruthy();
    }
    expect(userRows(db)).toHaveLength(0);
  });

  it('enforces case-insensitive username uniqueness (409 username_taken)', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const first = await register(env, { username: 'Alice_01' });
    expect(first.status).toBe(201);
    const dup = await register(env, { username: 'alice_01', password: 'another password' });
    expect(dup.status).toBe(409);
    expect(dup.json.error).toBe('username_taken');
    expect(userRows(db)).toHaveLength(1);
  });

  it('rejects failed Turnstile with 403 before creating a user, and returns 503 when the secret is unset', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { calls } = installTurnstileMock();
    const bad = await register(env, { turnstileToken: 'bad-token' });
    expect(bad.status).toBe(403);
    expect(bad.json.error).toBe('turnstile_failed');
    const missing = await register(env, { turnstileToken: '' });
    expect(missing.status).toBe(403);
    expect(missing.json.error).toBe('turnstile_failed');
    // Empty token fails before calling siteverify; only the bad token hits fetch.
    expect(calls).toHaveLength(1);
    expect(userRows(db)).toHaveLength(0);

    const unset = await register(makeEnv(db, { TURNSTILE_SECRET: undefined }));
    expect(unset.status).toBe(503);
    expect(unset.json.error).toBe('turnstile_unavailable');
    expect(userRows(db)).toHaveLength(0);
  });

  it('rate limits registration by hashed IP and never stores the raw IP', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    for (let i = 0; i < 10; i += 1) {
      const res = await register(env, { username: `user_${i}` }, '198.51.100.7');
      expect(res.status).toBe(201);
    }
    const limited = await register(env, { username: 'user_10' }, '198.51.100.7');
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe('rate_limited');
    expect(Number(limited.res.headers.get('Retry-After'))).toBeGreaterThan(0);
    const otherIp = await register(env, { username: 'user_11' }, '198.51.100.8');
    expect(otherIp.status).toBe(201);
    const keys: any[] = db.raw.prepare('SELECT bucket_key FROM rate_limits').all();
    expect(keys.length).toBeGreaterThan(0);
    expect(JSON.stringify(keys)).not.toContain('198.51.100.7');
  });

  it('returns 400 invalid_json and 413 payload_too_large for malformed or oversized bodies', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const bad = await handleRequest(rawReq('/v1/auth/register', 'POST', '{not json'), env);
    expect(bad.status).toBe(400);
    expect((await bad.json() as any).error).toBe('invalid_json');
    const array = await handleRequest(rawReq('/v1/auth/register', 'POST', '[]'), env);
    expect(array.status).toBe(400);
    expect((await array.json() as any).error).toBe('invalid_json');
    const huge = await handleRequest(
      rawReq('/v1/auth/register', 'POST', JSON.stringify({ username: 'alice_01', password: 'x'.repeat(9000) })),
      env,
    );
    expect(huge.status).toBe(413);
    expect((await huge.json() as any).error).toBe('payload_too_large');
  });

  it('rejects non-POST methods with 405 and unknown auth paths with 404', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const get = await handleRequest(req('/v1/auth/register'), env);
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST, OPTIONS');
    const unknown = await handleRequest(req('/v1/auth/nope'), env);
    expect(unknown.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

describe('POST /v1/auth/login', () => {
  it('logs in with correct credentials, is case-insensitive on username and returns no recovery codes', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    expect(reg.status).toBe(201);
    const res = await login(env, 'ALICE_01', PASSWORD);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.json.token).not.toBe(reg.json.token);
    expect(res.json.user).toEqual(reg.json.user);
    expect(res.json.recoveryCodes).toBeUndefined();
    expect(res.res.headers.get('Cache-Control')).toBe('no-store');
    expect(sessionRows(db)).toHaveLength(2);
    const me = await getMe(env, res.json.token);
    expect(me.status).toBe(200);
    expect(me.json.user.username).toBe('alice_01');
  });

  it('returns the same generic invalid_credentials for wrong password and unknown username', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    await register(env);
    const wrongPassword = await login(env, 'alice_01', 'wrong password!!');
    const unknownUser = await login(env, 'nobody_here', 'wrong password!!');
    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(wrongPassword.json).toEqual({
      ok: false,
      error: 'invalid_credentials',
      message: 'Invalid username or password.',
    });
    expect(unknownUser.json).toEqual(wrongPassword.json);
    expect(sessionRows(db)).toHaveLength(1);
  });

  it('rejects failed Turnstile with 403 (like submissions) and 503 when the secret is unset', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    await register(env);
    const bad = await login(env, 'alice_01', PASSWORD, { turnstileToken: 'bad-token' });
    expect(bad.status).toBe(403);
    expect(bad.json.error).toBe('turnstile_failed');
    expect(sessionRows(db)).toHaveLength(1);
    const unset = await login(makeEnv(db, { TURNSTILE_SECRET: undefined }), 'alice_01', PASSWORD);
    expect(unset.status).toBe(503);
    expect(unset.json.error).toBe('turnstile_unavailable');
  });

  it('validates payload shape (400 invalid_request)', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const missing = await handleRequest(jsonReq('/v1/auth/login', 'POST', { username: '', password: '', turnstileToken: 'valid-token' }), env);
    expect(missing.status).toBe(400);
    const missingJson = await missing.json() as any;
    expect(missingJson.error).toBe('invalid_request');
    expect(missingJson.fieldErrors.username).toBeTruthy();
    expect(missingJson.fieldErrors.password).toBeTruthy();
    const longPass = await login(env, 'alice_01', 'x'.repeat(129));
    expect(longPass.status).toBe(400);
    expect(longPass.json.fieldErrors.password).toBeTruthy();
  });

  it('blocks disabled accounts (403 account_disabled) and invalidates their live sessions', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    db.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(reg.json.user.id);
    const res = await login(env, 'alice_01', PASSWORD);
    expect(res.status).toBe(403);
    expect(res.json.error).toBe('account_disabled');
    const me = await getMe(env, reg.json.token);
    expect(me.status).toBe(403);
    expect(me.json.error).toBe('account_disabled');
  });

  it('rate limits by normalized username across IPs and by hashed IP', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    await register(env);
    for (let i = 0; i < 10; i += 1) {
      const res = await login(env, i % 2 === 0 ? 'alice_01' : 'ALICE_01', 'wrong password!!', {}, `203.0.113.${20 + i}`);
      expect(res.status).toBe(401);
    }
    const limited = await login(env, 'alice_01', PASSWORD, {}, '203.0.113.99');
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe('rate_limited');
    // Even a completely different username from a fresh IP still works.
    const other = await login(env, 'other_user', 'whatever password', {}, '203.0.113.100');
    expect(other.status).toBe(401);

    const keys: any[] = db.raw.prepare("SELECT bucket_key FROM rate_limits WHERE bucket_key LIKE 'login-user-%'").all();
    expect(keys.length).toBeGreaterThan(0);
    expect(JSON.stringify(keys)).not.toContain('alice_01');
  });

  it('rate limits login attempts by hashed IP before parsing the body', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    for (let i = 0; i < 30; i += 1) {
      const res = await handleRequest(rawReq('/v1/auth/login', 'POST', '{bad json', { 'CF-Connecting-IP': '192.0.2.44' }), env);
      expect(res.status).toBe(400);
    }
    const limited = await handleRequest(
      jsonReq('/v1/auth/login', 'POST', { username: 'x', password: 'y', turnstileToken: 'valid-token' }, { 'CF-Connecting-IP': '192.0.2.44' }),
      env,
    );
    expect(limited.status).toBe(429);
    const keys: any[] = db.raw.prepare('SELECT bucket_key FROM rate_limits').all();
    expect(JSON.stringify(keys)).not.toContain('192.0.2.44');
  });
});

// ---------------------------------------------------------------------------
// Sessions: auth, expiry, revocation, logout
// ---------------------------------------------------------------------------

describe('bearer sessions + GET /v1/me + logout', () => {
  it('returns 401 for missing, malformed, unknown, expired and revoked tokens', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const token = reg.json.token as string;

    const missing = await getMe(env, null);
    expect(missing.status).toBe(401);
    expect(missing.json.error).toBe('unauthorized');
    const malformed = await getMe(env, null, { Authorization: 'Basic abc' });
    expect(malformed.status).toBe(401);
    expect(malformed.json.error).toBe('unauthorized');
    const unknown = await getMe(env, 'not-a-real-session-token');
    expect(unknown.status).toBe(401);
    expect(unknown.json.error).toBe('invalid_session');

    // Expired session.
    db.raw.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run('2020-01-01T00:00:00.000Z', await sha256Hex(token));
    const expired = await getMe(env, token);
    expect(expired.status).toBe(401);
    expect(expired.json.error).toBe('invalid_session');

    // Fresh session, then revoke via logout.
    const relog = await login(env, 'alice_01', PASSWORD);
    const live = relog.json.token as string;
    expect((await getMe(env, live)).status).toBe(200);
    const out = await handleRequest(req('/v1/auth/logout', { method: 'POST', headers: authHeaders(live) }), env);
    expect(out.status).toBe(200);
    const revoked = await getMe(env, live);
    expect(revoked.status).toBe(401);
    expect(revoked.json.error).toBe('invalid_session');
  });

  it('GET /v1/me returns profile, usage, limits and no-store', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const me = await getMe(env, reg.json.token);
    expect(me.status).toBe(200);
    expect(me.res.headers.get('Cache-Control')).toBe('no-store');
    expect(me.json).toEqual({
      ok: true,
      user: reg.json.user,
      usage: { buildsCount: 0, bytesUsed: 0, tombstonedCount: 0, totalBuilds: 0 },
      limits: { ...BUILD_LIMITS },
    });
    expect(me.json.limits).toMatchObject({
      maxActiveBuilds: 50,
      maxActiveBytes: 2 * 1024 * 1024,
      maxBuildBytes: 131072,
      maxMetaBytes: 16384,
      maxTitleLength: 120,
      maxImportItems: 50,
      maxPageSize: 200,
    });
  });

  it('logout is idempotent for a bearer token and requires a bearer header', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const token = reg.json.token as string;
    const first = await handleRequest(req('/v1/auth/logout', { method: 'POST', headers: authHeaders(token) }), env);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, revoked: true });
    const second = await handleRequest(req('/v1/auth/logout', { method: 'POST', headers: authHeaders(token) }), env);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, revoked: false });
    const unknown = await handleRequest(req('/v1/auth/logout', { method: 'POST', headers: authHeaders('unknown-token-value') }), env);
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ ok: true, revoked: false });
    const noHeader = await handleRequest(req('/v1/auth/logout', { method: 'POST' }), env);
    expect(noHeader.status).toBe(401);
    const getLogout = await handleRequest(req('/v1/auth/logout'), env);
    expect(getLogout.status).toBe(405);
    expect(getLogout.headers.get('Allow')).toBe('POST, OPTIONS');
  });

  it('throttles last_seen_at updates to at most once every 5 minutes', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const token = reg.json.token as string;
    const tokenHash = await sha256Hex(token);
    await getMe(env, token);
    const recent: any = db.raw.prepare('SELECT last_seen_at FROM sessions WHERE token_hash = ?').get(tokenHash);
    await getMe(env, token);
    const unchanged: any = db.raw.prepare('SELECT last_seen_at FROM sessions WHERE token_hash = ?').get(tokenHash);
    expect(unchanged.last_seen_at).toBe(recent.last_seen_at);
    const old = '2020-01-01T00:00:00.000Z';
    db.raw.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(old, tokenHash);
    await getMe(env, token);
    const updated: any = db.raw.prepare('SELECT last_seen_at FROM sessions WHERE token_hash = ?').get(tokenHash);
    expect(updated.last_seen_at).not.toBe(old);
    expect(Date.parse(updated.last_seen_at)).toBeGreaterThan(Date.now() - 60_000);
  });
});

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

describe('POST /v1/auth/recover', () => {
  it('replaces password, consumes the code, revokes all sessions, returns fresh codes and auto-login token', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const oldToken = reg.json.token as string;
    const oldCodes: string[] = reg.json.recoveryCodes;
    const oldHash = userRows(db)[0].password_hash;

    // Wrong code and unknown user produce the same generic error.
    const wrong = await recover(env, { username: 'alice_01', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassword: 'brand new password' });
    const unknown = await recover(env, { username: 'nobody_here', recoveryCode: oldCodes[0], newPassword: 'brand new password' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.json).toEqual({
      ok: false,
      error: 'invalid_recovery',
      message: 'Invalid username or recovery code, or the recovery request could not be completed.',
    });
    expect(unknown.json).toEqual(wrong.json);
    expect(userRows(db)[0].password_hash).toBe(oldHash);

    // Code input is case-insensitive and ignores dashes/spaces.
    const messyCode = oldCodes[0].toLowerCase().replace(/-/g, ' ');
    const ok = await recover(env, { username: 'ALICE_01', recoveryCode: messyCode, newPassword: 'brand new password' });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ok.json.user).toMatchObject({ username: 'alice_01', displayName: 'Alice' });
    expect(ok.json.recoveryCodes).toHaveLength(10);
    const freshCodes: string[] = ok.json.recoveryCodes;
    const freshSet = new Set(freshCodes);
    for (const oldCode of oldCodes) expect(freshSet.has(oldCode)).toBe(false);

    // New auto-login token works, old session was revoked.
    expect((await getMe(env, ok.json.token)).status).toBe(200);
    const oldSession = await getMe(env, oldToken);
    expect(oldSession.status).toBe(401);
    const sessions = sessionRows(db);
    expect(sessions).toHaveLength(2);
    const active = sessions.filter((s) => s.revoked_at === null);
    expect(active).toHaveLength(1);
    expect(active[0].token_hash).toBe(await sha256Hex(ok.json.token));

    // Old password fails, new password works.
    expect((await login(env, 'alice_01', PASSWORD)).status).toBe(401);
    const relog = await login(env, 'alice_01', 'brand new password');
    expect(relog.status).toBe(200);

    // Code is single-use: replaying it fails, and other old codes are also dead.
    const replay = await recover(env, { username: 'alice_01', recoveryCode: oldCodes[0], newPassword: 'another password 3' });
    expect(replay.status).toBe(401);
    expect(replay.json.error).toBe('invalid_recovery');
    const otherOld = await recover(env, { username: 'alice_01', recoveryCode: oldCodes[5], newPassword: 'another password 3' });
    expect(otherOld.status).toBe(401);

    // A fresh recovery code works.
    const second = await recover(env, { username: 'alice_01', recoveryCode: freshCodes[3], newPassword: 'third password!!' });
    expect(second.status).toBe(200);
    expect(second.json.recoveryCodes).toHaveLength(10);
    expect(await login(env, 'alice_01', 'third password!!')).toMatchObject({ status: 200 });
  });

  it('enforces single-use under concurrent redemption of the same code', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const code = reg.json.recoveryCodes[0] as string;
    const [a, b] = await Promise.all([
      recover(env, { username: 'alice_01', recoveryCode: code, newPassword: 'first new password' }, '203.0.113.31'),
      recover(env, { username: 'alice_01', recoveryCode: code, newPassword: 'second new password' }, '203.0.113.32'),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 401]);
    const failures = [a, b].filter((r) => r.status !== 200);
    expect(failures[0].json.error).toBe('invalid_recovery');
    // Only one recovery can have won, so only one fresh session remains active.
    const activeSessions = sessionRows(db).filter((s) => s.revoked_at === null);
    expect(activeSessions).toHaveLength(1);
  });

  it('rejects Turnstile failure without consuming the code and validates payloads', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const code = reg.json.recoveryCodes[0] as string;
    const badTurnstile = await recover(env, {
      username: 'alice_01',
      recoveryCode: code,
      newPassword: 'brand new password',
      turnstileToken: 'bad-token',
    });
    expect(badTurnstile.status).toBe(403);
    expect(badTurnstile.json.error).toBe('turnstile_failed');
    const badPayload = await recover(env, { username: 'alice_01', recoveryCode: '', newPassword: 'short' });
    expect(badPayload.status).toBe(400);
    expect(badPayload.json.error).toBe('invalid_request');
    expect(badPayload.json.fieldErrors.recoveryCode).toBeTruthy();
    expect(badPayload.json.fieldErrors.newPassword).toBeTruthy();
    const unset = await handleRequest(
      jsonReq('/v1/auth/recover', 'POST', {
        username: 'alice_01',
        recoveryCode: code,
        newPassword: 'brand new password',
        turnstileToken: 'valid-token',
      }),
      makeEnv(db, { TURNSTILE_SECRET: undefined }),
    );
    expect(unset.status).toBe(503);
    // The code was not consumed by any failed attempt.
    const ok = await recover(env, { username: 'alice_01', recoveryCode: code, newPassword: 'brand new password' });
    expect(ok.status).toBe(200);
  });

  it('rate limits recovery by hashed IP before parsing the body', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    for (let i = 0; i < 10; i += 1) {
      const res = await handleRequest(rawReq('/v1/auth/recover', 'POST', '{bad json', { 'CF-Connecting-IP': '192.0.2.77' }), env);
      expect(res.status).toBe(400);
    }
    const limited = await handleRequest(
      jsonReq('/v1/auth/recover', 'POST', { username: 'a', recoveryCode: 'b', newPassword: 'c', turnstileToken: 'valid-token' }, { 'CF-Connecting-IP': '192.0.2.77' }),
      env,
    );
    expect(limited.status).toBe(429);
    expect((await limited.json() as any).error).toBe('rate_limited');
  });
});

// ---------------------------------------------------------------------------
// Password change
// ---------------------------------------------------------------------------

describe('POST /v1/auth/password', () => {
  it('changes the password, keeps the current session and revokes other sessions', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const tokenA = reg.json.token as string;
    const second = await login(env, 'alice_01', PASSWORD);
    const tokenB = second.json.token as string;
    const codesBefore = userRows(db)[0].recovery_codes_json;

    const res = await changePassword(env, tokenA, { currentPassword: PASSWORD, newPassword: 'a brand new password' });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, revokedOtherSessions: 1 });
    expect((await getMe(env, tokenA)).status).toBe(200);
    expect((await getMe(env, tokenB)).status).toBe(401);
    expect((await login(env, 'alice_01', PASSWORD)).status).toBe(401);
    expect((await login(env, 'alice_01', 'a brand new password')).status).toBe(200);
    // Recovery codes are not rotated by an ordinary password change.
    expect(userRows(db)[0].recovery_codes_json).toBe(codesBefore);
  });

  it('requires auth, verifies the current password and validates the new password', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const token = reg.json.token as string;
    expect((await changePassword(env, null, { currentPassword: PASSWORD, newPassword: 'a brand new password' })).status).toBe(401);
    const wrong = await changePassword(env, token, { currentPassword: 'not the password', newPassword: 'a brand new password' });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error).toBe('invalid_password');
    const weak = await changePassword(env, token, { currentPassword: PASSWORD, newPassword: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.json.error).toBe('invalid_request');
    expect(weak.json.fieldErrors.newPassword).toBeTruthy();
    const same = await changePassword(env, token, { currentPassword: PASSWORD, newPassword: PASSWORD });
    expect(same.status).toBe(400);
    expect(same.json.fieldErrors.newPassword).toBeTruthy();
    // Password unchanged after failures.
    expect((await login(env, 'alice_01', PASSWORD)).status).toBe(200);
  });

  it('rate limits password changes per IP + user', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const reg = await register(env);
    const token = reg.json.token as string;
    for (let i = 0; i < 10; i += 1) {
      const res = await handleRequest(
        rawReq('/v1/auth/password', 'POST', '{bad json', { ...authHeaders(token), 'CF-Connecting-IP': '192.0.2.88' }),
        env,
      );
      expect(res.status).toBe(400);
    }
    const limited = await handleRequest(
      rawReq('/v1/auth/password', 'POST', '{}', { ...authHeaders(token), 'CF-Connecting-IP': '192.0.2.88' }),
      env,
    );
    expect(limited.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// CORS + availability
// ---------------------------------------------------------------------------

describe('auth CORS + database availability', () => {
  it('keeps the CORS allowlist with Vary: Origin and no-store on auth responses', async () => {
    const db = makeD1();
    const env = makeEnv(db, { ALLOWED_ORIGIN: 'https://irulansb.github.io,http://localhost:5173' });
    installTurnstileMock();
    const preflight = await handleRequest(
      req('/v1/auth/login', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://irulansb.github.io',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://irulansb.github.io');
    expect(preflight.headers.get('Vary')).toBe('Origin');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');

    const reg = await register(env, { username: 'cors_user' });
    expect(reg.status).toBe(201);
    const blocked = await handleRequest(
      req('/v1/auth/login', {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '203.0.113.55',
        },
        body: JSON.stringify({ username: 'cors_user', password: 'wrong password', turnstileToken: 'valid-token' }),
      }),
      env,
    );
    expect(blocked.status).toBe(401);
    expect(blocked.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const allowed = await handleRequest(
      req('/v1/auth/login', {
        method: 'POST',
        headers: {
          Origin: 'https://irulansb.github.io',
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '203.0.113.55',
        },
        body: JSON.stringify({ username: 'cors_user', password: 'wrong password', turnstileToken: 'valid-token' }),
      }),
      env,
    );
    expect(allowed.status).toBe(401);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://irulansb.github.io');
    expect(allowed.headers.get('Vary')).toBe('Origin');
    expect(allowed.headers.get('Cache-Control')).toBe('no-store');
  });

  it('returns 503 database_unavailable for auth/me routes when ATLAS_DB is not bound and lists endpoints when bound', async () => {
    const env: Env = { ALLOWED_ORIGIN: '*', TURNSTILE_SECRET };
    for (const [path, method] of [
      ['/v1/auth/register', 'POST'],
      ['/v1/auth/login', 'POST'],
      ['/v1/auth/logout', 'POST'],
      ['/v1/auth/recover', 'POST'],
      ['/v1/auth/password', 'POST'],
      ['/v1/me', 'GET'],
      ['/v1/me/builds', 'GET'],
      ['/v1/me/builds/build_12345678', 'GET'],
      ['/v1/me/builds/import', 'POST'],
    ] as const) {
      const res = await handleRequest(req(path, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) }), env);
      expect(res.status).toBe(503);
      expect((await res.json() as any).error).toBe('database_unavailable');
    }

    const db = makeD1();
    const root: any = await (await handleRequest(req('/'), makeEnv(db))).json();
    expect(root.endpoints).toMatchObject({
      authRegister: 'POST /v1/auth/register',
      authLogin: 'POST /v1/auth/login',
      authLogout: 'POST /v1/auth/logout',
      authRecover: 'POST /v1/auth/recover',
      authPassword: 'POST /v1/auth/password',
      me: 'GET /v1/me',
      myBuilds: 'GET /v1/me/builds?since=',
      myBuild: 'GET|PUT|DELETE /v1/me/builds/{id}',
      myBuildsImport: 'POST /v1/me/builds/import',
    });
  });
});
