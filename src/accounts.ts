/**
 * Workstream D Phase 1: accounts, bearer sessions, recovery codes and the
 * /v1/auth/* + /v1/me endpoints (D1-backed, zero-cost Cloudflare only).
 *
 * - Passwords: PBKDF2-SHA256 (100,000 iterations), 16-byte random salt, 32-byte
 *   derived key stored hex; verification uses a constant-time comparison.
 * - Sessions: 256-bit random base64url bearer token; only SHA-256(token) hex is
 *   stored in D1 (`sessions.token_hash`). No cookies are used or set.
 * - Recovery codes: 10 single-use readable codes (80 bits each), stored only as
 *   SHA-256 hashes. Successful recovery replaces all codes, sets the new
 *   password, revokes every session and auto-logs-in with a fresh session.
 * - Login/register/recover are protected by credential checks and D1 rate limits
 *   whose keys hash the client IP / normalized username / user id (raw values
 *   never stored); password-change is bearer-authenticated + rate limited. These
 *   account flows do not require Turnstile (only public UGC writes do).
 */
import {
  consumeRateLimits,
  getClientIp,
  rateLimitedResponse,
  readJsonBody,
  sha256Hex,
  timingSafeEqualString,
  type RateLimitRule,
} from './atlas';
import { isRecord, jsonResponse, type D1DatabaseLike, type Env } from './core';
import {
  BACKUP_LIMITS,
  computeBackupUsage,
  getBackupGlobalStatus,
  getDailyStatus,
  maybeMigrateLegacyBuilds,
  publicBackupLimits,
  resetsAtIso,
  type BackupDailyStatus,
  type BackupGlobalStatus,
  type BackupUsage,
} from './backup_store';

export { BACKUP_LIMITS, BUILD_LIMITS } from './backup_store';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const AUTH_BODY_MAX_BYTES = 8 * 1024;
export const PBKDF2_ITERATIONS = 100_000;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 24;
export const USERNAME_RE = /^[A-Za-z0-9_]{3,24}$/;
export const DISPLAY_NAME_MAX_LENGTH = 60;
export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_LENGTH = 16; // 16 chars from a 32-char alphabet = 80 bits
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
export const SESSION_LAST_SEEN_UPDATE_MS = 5 * 60 * 1000;
export const SESSION_TOKEN_BYTES = 32; // 256 bits -> 43-char base64url
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BITS = 256;

export const AUTH_RATE_LIMITS = {
  registerIpHour: { limit: 10, windowSeconds: 3600 },
  registerIpDay: { limit: 30, windowSeconds: 86400 },
  loginIp10m: { limit: 30, windowSeconds: 600 },
  loginIpDay: { limit: 200, windowSeconds: 86400 },
  loginUser10m: { limit: 10, windowSeconds: 600 },
  loginUserHour: { limit: 30, windowSeconds: 3600 },
  recoverIp10m: { limit: 10, windowSeconds: 600 },
  recoverIpDay: { limit: 30, windowSeconds: 86400 },
  recoverUser10m: { limit: 10, windowSeconds: 600 },
  passwordChangeIp10m: { limit: 10, windowSeconds: 600 },
  passwordChangeUser10m: { limit: 10, windowSeconds: 600 },
} as const;

export interface AccountsContext {
  env: Env;
  /** ATLAS_DB: users, sessions, submissions. */
  db: D1DatabaseLike;
  /** BACKUP_DB: dedicated cloud-backup database (optional for auth-only test/deploy states). */
  backupDb?: D1DatabaseLike;
  corsOrigin: string | null;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  createdAt: string;
  updatedAt: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  password_salt: string;
  pbkdf2_iterations: number;
  recovery_codes_json: string;
  created_at: string;
  updated_at: string;
  disabled: number;
}

export interface RecoveryCodeRecord {
  hash: string;
  usedAt: string | null;
}

const encoder = new TextEncoder();
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars, no I/O/0/1
const DUMMY_PASSWORD_SALT = '000102030405060708090a0b0c0d0e0f';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function rateSecret(env: Env): string {
  // Same derivation as the Atlas submission/vote rate limits.
  return nonEmptyString(env.ADMIN_TOKEN) ?? 'iru-api-rate-limit';
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  const buffer = new ArrayBuffer(hex.length / 2);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|constraint/i.test(message);
}

async function dbFirst<T>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...params).first<T>();
}

export function publicUserFromRow(row: {
  id: string;
  username: string;
  display_name: string;
  created_at: string;
  updated_at: string;
}): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Crypto helpers (Web Crypto: Workers + Node)
// ---------------------------------------------------------------------------

export async function derivePasswordHash(
  password: string,
  saltHex: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<string> {
  const salt = hexToBytes(saltHex);
  if (!salt) throw new Error('Invalid password salt.');
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    PASSWORD_HASH_BITS,
  );
  return bytesToHex(new Uint8Array(bits));
}

export async function hashPassword(
  password: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<{ hash: string; salt: string; iterations: number }> {
  const saltBytes = new Uint8Array(PASSWORD_SALT_BYTES);
  crypto.getRandomValues(saltBytes);
  const salt = bytesToHex(saltBytes);
  const hash = await derivePasswordHash(password, salt, iterations);
  return { hash, salt, iterations };
}

export async function verifyPassword(
  password: string,
  salt: string,
  expectedHash: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<boolean> {
  try {
    const derived = await derivePasswordHash(password, salt, iterations);
    return await timingSafeEqualString(derived, expectedHash);
  } catch {
    return false;
  }
}

/** Derives a throwaway PBKDF2 hash so unknown-username logins cost the same as known ones. */
async function dummyVerifyPassword(password: string): Promise<void> {
  try {
    await derivePasswordHash(password, DUMMY_PASSWORD_SALT, PBKDF2_ITERATIONS);
  } catch {
    // Ignore: timing equalization is best-effort.
  }
}

export function generateSessionToken(): string {
  const bytes = new Uint8Array(SESSION_TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function hashSessionToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export function generateUserId(): string {
  return `usr_${randomHex(12)}`;
}

export function generateRecoveryCode(): string {
  const bytes = new Uint8Array(RECOVERY_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let raw = '';
  for (const byte of bytes) raw += RECOVERY_ALPHABET[byte & 31];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

/** Canonical recovery code form: uppercase alphanumerics only (dashes/spaces ignored). */
export function normalizeRecoveryCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(normalizeRecoveryCode(code));
}

export async function generateRecoveryCodes(): Promise<{
  codes: string[];
  records: RecoveryCodeRecord[];
}> {
  const codes: string[] = [];
  const records: RecoveryCodeRecord[] = [];
  const seen = new Set<string>();
  while (codes.length < RECOVERY_CODE_COUNT) {
    const code = generateRecoveryCode();
    const canonical = normalizeRecoveryCode(code);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    codes.push(code);
    records.push({ hash: await hashRecoveryCode(code), usedAt: null });
  }
  return { codes, records };
}

export function parseRecoveryCodes(raw: string): RecoveryCodeRecord[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RecoveryCodeRecord[] = [];
    for (const item of parsed) {
      if (isRecord(item) && typeof item.hash === 'string') {
        out.push({
          hash: item.hash,
          usedAt: typeof item.usedAt === 'string' ? item.usedAt : null,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateUsername(
  raw: unknown,
): { ok: true; username: string } | { ok: false; message: string } {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, message: 'Username is required.' };
  }
  if (!USERNAME_RE.test(raw)) {
    return {
      ok: false,
      message: `Username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters using letters, numbers or underscore.`,
    };
  }
  // Canonical stored form is lowercase; uniqueness is case-insensitive (COLLATE NOCASE).
  return { ok: true, username: raw.toLowerCase() };
}

export function validatePassword(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'Password is required.';
  if (raw.length > 512) return `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`;
  const length = [...raw].length;
  if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
    return `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`;
  }
  return null;
}

export function normalizeDisplayName(
  raw: unknown,
  fallback: string,
): { ok: true; value: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  if (typeof raw !== 'string') return { ok: false, message: 'Display name must be a string.' };
  const collapsed = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if ([...collapsed].length > DISPLAY_NAME_MAX_LENGTH) {
    return { ok: false, message: `Display name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters.` };
  }
  return { ok: true, value: collapsed || fallback };
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  if (token.length === 0 || token.length > 512) return null;
  return token;
}

function normalizedLoginUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 64) return null;
  return normalized;
}

// ---------------------------------------------------------------------------
// Sessions + request authentication
// ---------------------------------------------------------------------------

export interface SessionRecord {
  token: string;
  tokenHash: string;
  expiresAt: string;
}

export async function createSession(
  db: D1DatabaseLike,
  userId: string,
  nowMs: number = Date.now(),
): Promise<SessionRecord> {
  const token = generateSessionToken();
  const tokenHash = await hashSessionToken(token);
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .bind(tokenHash, userId, nowIso, expiresAt, nowIso)
    .run();
  return { token, tokenHash, expiresAt };
}

export interface AuthenticatedSession {
  user: PublicUser;
  tokenHash: string;
  expiresAt: string;
}

export type AuthFailure =
  | { ok: false; status: 401; error: 'unauthorized' | 'invalid_session'; message: string }
  | { ok: false; status: 403; error: 'account_disabled'; message: string };

interface SessionUserRow {
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
  last_seen_at: string;
  id: string;
  username: string;
  display_name: string;
  created_at: string;
  updated_at: string;
  disabled: number;
}

export async function authenticateRequest(
  request: Request,
  db: D1DatabaseLike,
  nowMs: number = Date.now(),
): Promise<{ ok: true; session: AuthenticatedSession } | AuthFailure> {
  const token = extractBearerToken(request);
  if (!token) {
    return { ok: false, status: 401, error: 'unauthorized', message: 'Authentication required.' };
  }
  const tokenHash = await hashSessionToken(token);
  const row = await dbFirst<SessionUserRow>(
    db,
    `SELECT s.token_hash, s.expires_at, s.revoked_at, s.last_seen_at,
            u.id, u.username, u.display_name, u.created_at, u.updated_at, u.disabled
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    tokenHash,
  );
  const nowIso = new Date(nowMs).toISOString();
  if (!row || row.revoked_at != null || row.expires_at <= nowIso) {
    return { ok: false, status: 401, error: 'invalid_session', message: 'Session is invalid or expired.' };
  }
  if (Number(row.disabled) !== 0) {
    return { ok: false, status: 403, error: 'account_disabled', message: 'Account is disabled.' };
  }
  const lastSeenMs = Date.parse(row.last_seen_at);
  if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= SESSION_LAST_SEEN_UPDATE_MS) {
    await db
      .prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .bind(nowIso, tokenHash)
      .run();
  }
  return {
    ok: true,
    session: {
      user: publicUserFromRow(row),
      tokenHash,
      expiresAt: row.expires_at,
    },
  };
}

export function authFailureResponse(failure: AuthFailure, corsOrigin: string | null): Response {
  return jsonResponse(
    { ok: false, error: failure.error, message: failure.message },
    { status: failure.status, corsOrigin, cacheControl: 'no-store' },
  );
}

// ---------------------------------------------------------------------------
// Auth responses
// ---------------------------------------------------------------------------

function authJson(
  ctx: AccountsContext,
  body: unknown,
  status: number = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(body, {
    status,
    corsOrigin: ctx.corsOrigin,
    cacheControl: 'no-store',
    ...(extraHeaders ? { extraHeaders } : {}),
  });
}

function errorJson(
  ctx: AccountsContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return authJson(ctx, { ok: false, error, message, ...extra }, status);
}

function usernameTakenResponse(ctx: AccountsContext): Response {
  return errorJson(
    ctx,
    409,
    'username_taken',
    'That username is already taken.',
    { fieldErrors: { username: 'Username is already taken.' } },
  );
}

function invalidCredentialsResponse(ctx: AccountsContext): Response {
  return errorJson(ctx, 401, 'invalid_credentials', 'Invalid username or password.');
}

function invalidRecoveryResponse(ctx: AccountsContext): Response {
  return errorJson(
    ctx,
    401,
    'invalid_recovery',
    'Invalid username or recovery code, or the recovery request could not be completed.',
  );
}

async function applyRateLimits(
  ctx: AccountsContext,
  rules: Array<{ bucket: string; config: { limit: number; windowSeconds: number }; subject: string }>,
  nowMs: number,
): Promise<Response | null> {
  const checks: RateLimitRule[] = rules.map((rule) => ({
    bucket: rule.bucket,
    limit: rule.config.limit,
    windowSeconds: rule.config.windowSeconds,
    subject: rule.subject,
  }));
  const result = await consumeRateLimits(ctx.db, rateSecret(ctx.env), checks, nowMs);
  if (!result.ok) return rateLimitedResponse(result.retryAfter, ctx.corsOrigin);
  return null;
}

// ---------------------------------------------------------------------------
// POST /v1/auth/register
// ---------------------------------------------------------------------------

export async function handleAuthRegister(request: Request, ctx: AccountsContext): Promise<Response> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ip = getClientIp(request);
  const limited = await applyRateLimits(
    ctx,
    [
      { bucket: 'register-ip-1h', config: AUTH_RATE_LIMITS.registerIpHour, subject: ip },
      { bucket: 'register-ip-1d', config: AUTH_RATE_LIMITS.registerIpDay, subject: ip },
    ],
    nowMs,
  );
  if (limited) return limited;

  const parsedBody = await readJsonBody(request, AUTH_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return errorJson(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const body = parsedBody.body;
  const fieldErrors: Record<string, string> = {};
  const usernameCheck = validateUsername(body.username);
  if (!usernameCheck.ok) fieldErrors.username = usernameCheck.message;
  const passwordError = validatePassword(body.password);
  if (passwordError) fieldErrors.password = passwordError;
  const displayCheck = normalizeDisplayName(
    body.displayName ?? body.display_name,
    usernameCheck.ok ? usernameCheck.username : '',
  );
  if (!displayCheck.ok) fieldErrors.displayName = displayCheck.message;
  if (Object.keys(fieldErrors).length > 0) {
    return errorJson(ctx, 400, 'invalid_registration', 'Registration payload is invalid.', { fieldErrors });
  }
  const username = usernameCheck.ok ? usernameCheck.username : '';
  const password = body.password as string;
  const displayName = displayCheck.ok ? displayCheck.value : '';

  const existing = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM users WHERE username = ? COLLATE NOCASE',
    username,
  );
  if (existing) return usernameTakenResponse(ctx);

  const passwordRecord = await hashPassword(password);
  const { codes, records } = await generateRecoveryCodes();
  const userId = generateUserId();
  try {
    await ctx.db
      .prepare(
        `INSERT INTO users (
           id, username, display_name, password_hash, password_salt, pbkdf2_iterations,
           recovery_codes_json, created_at, updated_at, disabled
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .bind(
        userId,
        username,
        displayName,
        passwordRecord.hash,
        passwordRecord.salt,
        passwordRecord.iterations,
        JSON.stringify(records),
        nowIso,
        nowIso,
      )
      .run();
  } catch (error) {
    if (isUniqueConstraintError(error)) return usernameTakenResponse(ctx);
    throw error;
  }

  const session = await createSession(ctx.db, userId, nowMs);
  const user: PublicUser = { id: userId, username, displayName, createdAt: nowIso, updatedAt: nowIso };
  return authJson(
    ctx,
    { ok: true, token: session.token, expiresAt: session.expiresAt, user, recoveryCodes: codes },
    201,
  );
}

// ---------------------------------------------------------------------------
// POST /v1/auth/login
// ---------------------------------------------------------------------------

export async function handleAuthLogin(request: Request, ctx: AccountsContext): Promise<Response> {
  const nowMs = Date.now();
  const ip = getClientIp(request);
  const ipLimited = await applyRateLimits(
    ctx,
    [
      { bucket: 'login-ip-10m', config: AUTH_RATE_LIMITS.loginIp10m, subject: ip },
      { bucket: 'login-ip-1d', config: AUTH_RATE_LIMITS.loginIpDay, subject: ip },
    ],
    nowMs,
  );
  if (ipLimited) return ipLimited;

  const parsedBody = await readJsonBody(request, AUTH_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return errorJson(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const body = parsedBody.body;
  const fieldErrors: Record<string, string> = {};
  const normalizedUsername = normalizedLoginUsername(body.username);
  if (!normalizedUsername) fieldErrors.username = 'Username is required.';
  if (typeof body.password !== 'string' || body.password.length === 0) {
    fieldErrors.password = 'Password is required.';
  } else if (body.password.length > PASSWORD_MAX_LENGTH) {
    fieldErrors.password = `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`;
  }
  if (Object.keys(fieldErrors).length > 0) {
    return errorJson(ctx, 400, 'invalid_request', 'Login payload is invalid.', { fieldErrors });
  }
  const username = normalizedUsername as string;
  const password = body.password as string;

  const userLimited = await applyRateLimits(
    ctx,
    [
      { bucket: 'login-user-10m', config: AUTH_RATE_LIMITS.loginUser10m, subject: username },
      { bucket: 'login-user-1h', config: AUTH_RATE_LIMITS.loginUserHour, subject: username },
    ],
    nowMs,
  );
  if (userLimited) return userLimited;

  const user = await dbFirst<UserRow>(
    ctx.db,
    'SELECT * FROM users WHERE username = ? COLLATE NOCASE',
    username,
  );
  let valid = false;
  if (user) {
    const iterations = Number(user.pbkdf2_iterations) || PBKDF2_ITERATIONS;
    valid = await verifyPassword(password, user.password_salt, user.password_hash, iterations);
  } else {
    // Equalize timing so unknown usernames are not distinguishable by latency.
    await dummyVerifyPassword(password);
  }
  if (!user || !valid) return invalidCredentialsResponse(ctx);
  if (Number(user.disabled) !== 0) {
    return errorJson(ctx, 403, 'account_disabled', 'Account is disabled.');
  }
  const session = await createSession(ctx.db, user.id, nowMs);
  return authJson(ctx, {
    ok: true,
    token: session.token,
    expiresAt: session.expiresAt,
    user: publicUserFromRow(user),
  });
}

// ---------------------------------------------------------------------------
// POST /v1/auth/logout (idempotent)
// ---------------------------------------------------------------------------

export async function handleAuthLogout(request: Request, ctx: AccountsContext): Promise<Response> {
  const token = extractBearerToken(request);
  if (!token) {
    return errorJson(ctx, 401, 'unauthorized', 'Authentication required.');
  }
  const tokenHash = await hashSessionToken(token);
  const nowIso = new Date().toISOString();
  const result = await ctx.db
    .prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(nowIso, tokenHash)
    .run();
  const revoked = Number(result.meta?.changes ?? 0) > 0;
  return authJson(ctx, { ok: true, revoked });
}

// ---------------------------------------------------------------------------
// POST /v1/auth/recover
// ---------------------------------------------------------------------------

export async function handleAuthRecover(request: Request, ctx: AccountsContext): Promise<Response> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ip = getClientIp(request);
  const ipLimited = await applyRateLimits(
    ctx,
    [
      { bucket: 'recover-ip-10m', config: AUTH_RATE_LIMITS.recoverIp10m, subject: ip },
      { bucket: 'recover-ip-1d', config: AUTH_RATE_LIMITS.recoverIpDay, subject: ip },
    ],
    nowMs,
  );
  if (ipLimited) return ipLimited;

  const parsedBody = await readJsonBody(request, AUTH_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return errorJson(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const body = parsedBody.body;
  const fieldErrors: Record<string, string> = {};
  const normalizedUsername = normalizedLoginUsername(body.username);
  if (!normalizedUsername) fieldErrors.username = 'Username is required.';
  const rawCode = body.recoveryCode ?? body.recovery_code;
  if (typeof rawCode !== 'string' || normalizeRecoveryCode(rawCode).length === 0) {
    fieldErrors.recoveryCode = 'Recovery code is required.';
  } else if (rawCode.length > 64) {
    fieldErrors.recoveryCode = 'Recovery code is invalid.';
  }
  const rawNewPassword = body.newPassword ?? body.new_password;
  const newPasswordError = validatePassword(rawNewPassword);
  if (newPasswordError) fieldErrors.newPassword = newPasswordError;
  if (Object.keys(fieldErrors).length > 0) {
    return errorJson(ctx, 400, 'invalid_request', 'Recovery payload is invalid.', { fieldErrors });
  }
  const username = normalizedUsername as string;
  const recoveryCode = rawCode as string;
  const newPassword = rawNewPassword as string;

  const userLimited = await applyRateLimits(
    ctx,
    [{ bucket: 'recover-user-10m', config: AUTH_RATE_LIMITS.recoverUser10m, subject: username }],
    nowMs,
  );
  if (userLimited) return userLimited;

  const user = await dbFirst<UserRow>(
    ctx.db,
    'SELECT * FROM users WHERE username = ? COLLATE NOCASE',
    username,
  );
  if (!user || Number(user.disabled) !== 0) return invalidRecoveryResponse(ctx);

  const records = parseRecoveryCodes(user.recovery_codes_json);
  const providedHash = await hashRecoveryCode(recoveryCode);
  let matchedIndex = -1;
  for (let i = 0; i < records.length; i += 1) {
    const equal = await timingSafeEqualString(providedHash, records[i].hash);
    if (equal && records[i].usedAt == null && matchedIndex === -1) matchedIndex = i;
  }
  if (matchedIndex === -1) return invalidRecoveryResponse(ctx);

  const newPasswordRecord = await hashPassword(newPassword);
  const { codes: freshCodes, records: freshRecords } = await generateRecoveryCodes();
  // Optimistic single-use guard: the UPDATE only applies if the recovery-code
  // document is unchanged, so concurrent redemptions of one code cannot both win.
  const updated = await ctx.db
    .prepare(
      `UPDATE users
       SET password_hash = ?, password_salt = ?, pbkdf2_iterations = ?,
           recovery_codes_json = ?, updated_at = ?
       WHERE id = ? AND recovery_codes_json = ?`,
    )
    .bind(
      newPasswordRecord.hash,
      newPasswordRecord.salt,
      newPasswordRecord.iterations,
      JSON.stringify(freshRecords),
      nowIso,
      user.id,
      user.recovery_codes_json,
    )
    .run();
  if (Number(updated.meta?.changes ?? 0) !== 1) return invalidRecoveryResponse(ctx);

  await ctx.db
    .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .bind(nowIso, user.id)
    .run();

  // Auto-login choice: recovery returns a fresh session token alongside the
  // new one-time recovery codes, with every prior session revoked.
  const session = await createSession(ctx.db, user.id, nowMs);
  const updatedUser: PublicUser = {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    createdAt: user.created_at,
    updatedAt: nowIso,
  };
  return authJson(
    ctx,
    { ok: true, token: session.token, expiresAt: session.expiresAt, user: updatedUser, recoveryCodes: freshCodes },
    200,
  );
}

// ---------------------------------------------------------------------------
// POST /v1/auth/password (authenticated)
// ---------------------------------------------------------------------------

export async function handleAuthPassword(request: Request, ctx: AccountsContext): Promise<Response> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return authFailureResponse(auth, ctx.corsOrigin);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ip = getClientIp(request);
  const limited = await applyRateLimits(
    ctx,
    [
      { bucket: 'password-change-ip-10m', config: AUTH_RATE_LIMITS.passwordChangeIp10m, subject: ip },
      {
        bucket: 'password-change-user-10m',
        config: AUTH_RATE_LIMITS.passwordChangeUser10m,
        subject: auth.session.user.id,
      },
    ],
    nowMs,
  );
  if (limited) return limited;

  const parsedBody = await readJsonBody(request, AUTH_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return errorJson(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const body = parsedBody.body;
  const fieldErrors: Record<string, string> = {};
  const currentPassword = body.currentPassword ?? body.current_password;
  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    fieldErrors.currentPassword = 'Current password is required.';
  } else if (currentPassword.length > PASSWORD_MAX_LENGTH) {
    fieldErrors.currentPassword = `Current password must be at most ${PASSWORD_MAX_LENGTH} characters.`;
  }
  const rawNewPassword = body.newPassword ?? body.new_password;
  const newPasswordError = validatePassword(rawNewPassword);
  if (newPasswordError) fieldErrors.newPassword = newPasswordError;
  if (
    typeof currentPassword === 'string' &&
    typeof rawNewPassword === 'string' &&
    currentPassword === rawNewPassword
  ) {
    fieldErrors.newPassword = 'New password must be different from the current password.';
  }
  if (Object.keys(fieldErrors).length > 0) {
    return errorJson(ctx, 400, 'invalid_request', 'Password change payload is invalid.', { fieldErrors });
  }
  const current = currentPassword as string;
  const next = rawNewPassword as string;

  const user = await dbFirst<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', auth.session.user.id);
  if (!user) {
    return errorJson(ctx, 401, 'invalid_session', 'Session is invalid or expired.');
  }
  const verified = await verifyPassword(
    current,
    user.password_salt,
    user.password_hash,
    Number(user.pbkdf2_iterations) || PBKDF2_ITERATIONS,
  );
  if (!verified) {
    return errorJson(ctx, 403, 'invalid_password', 'Current password is incorrect.');
  }
  const nextRecord = await hashPassword(next);
  await ctx.db
    .prepare(
      `UPDATE users
       SET password_hash = ?, password_salt = ?, pbkdf2_iterations = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(nextRecord.hash, nextRecord.salt, nextRecord.iterations, nowIso, user.id)
    .run();
  const revoke = await ctx.db
    .prepare(
      'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND token_hash != ? AND revoked_at IS NULL',
    )
    .bind(nowIso, user.id, auth.session.tokenHash)
    .run();
  const revokedOtherSessions = Number(revoke.meta?.changes ?? 0);
  return authJson(ctx, { ok: true, revokedOtherSessions });
}

// ---------------------------------------------------------------------------
// GET /v1/me
// ---------------------------------------------------------------------------

interface UsageRow {
  active_count: number;
  active_bytes: number;
  tombstone_count: number;
  total_count: number;
}

export async function handleMe(request: Request, ctx: AccountsContext): Promise<Response> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return authFailureResponse(auth, ctx.corsOrigin);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const userId = auth.session.user.id;
  let usage: BackupUsage;
  let global: BackupGlobalStatus;
  let daily: BackupDailyStatus;
  if (ctx.backupDb) {
    await maybeMigrateLegacyBuilds(ctx.db, ctx.backupDb, userId, nowIso);
    usage = await computeBackupUsage(ctx.backupDb, userId);
    global = (await getBackupGlobalStatus(ctx.backupDb, nowMs)).status;
    daily = await getDailyStatus(ctx.backupDb, userId, nowMs);
  } else {
    // Fallback for auth-only deployments/tests without BACKUP_DB bound.
    const stats = await dbFirst<UsageRow>(
      ctx.db,
      `SELECT
         COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active_count,
         COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN size_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS tombstone_count,
         COUNT(*) AS total_count
       FROM user_builds WHERE user_id = ?`,
      userId,
    );
    const activeBytes = Number(stats?.active_bytes ?? 0);
    const tombstoneCount = Number(stats?.tombstone_count ?? 0);
    const totalBuilds = Number(stats?.total_count ?? 0);
    usage = {
      buildsCount: Number(stats?.active_count ?? 0),
      bytesUsed: activeBytes,
      versionsCount: 0,
      versionsBytes: 0,
      trashCount: 0,
      trashBytes: 0,
      tombstoneCount,
      tombstonedCount: tombstoneCount,
      totalBuilds,
      totalBytes: activeBytes,
      rows: totalBuilds,
    };
    const resetsAt = resetsAtIso(nowMs);
    global = { ok: true, paused: false, resetsAt };
    daily = {
      creditsRemaining: BACKUP_LIMITS.dailyWriteCredits,
      creditsUsed: 0,
      creditsLimit: BACKUP_LIMITS.dailyWriteCredits,
      syncCallsRemaining: BACKUP_LIMITS.dailySyncCalls,
      syncCallsUsed: 0,
      syncCallsLimit: BACKUP_LIMITS.dailySyncCalls,
      resetsAt,
    };
  }
  return authJson(ctx, {
    ok: true,
    user: auth.session.user,
    usage,
    limits: publicBackupLimits(),
    global,
    daily,
  });
}

// ---------------------------------------------------------------------------
// Endpoint index (shown at GET / only when D1 is bound)
// ---------------------------------------------------------------------------

export function accountEndpointIndex(): Record<string, unknown> {
  return {
    authRegister: 'POST /v1/auth/register',
    authLogin: 'POST /v1/auth/login',
    authLogout: 'POST /v1/auth/logout',
    authRecover: 'POST /v1/auth/recover',
    authPassword: 'POST /v1/auth/password',
    me: 'GET /v1/me',
    myBuilds: 'GET /v1/me/builds?since=',
    myBuild: 'GET|PUT|DELETE /v1/me/builds/{id}',
    myBuildsImport: 'POST /v1/me/builds/import',
    mySubmissions: 'GET /v1/me/submissions',
    mySubmission: 'GET /v1/me/submissions/{id}',
    mySubmissionRevisions: 'POST /v1/me/submissions/{id}/revisions',
    backupSync: 'POST /v1/me/backup/sync',
    backupUsage: 'GET /v1/me/backup/usage',
    myBuildVersions: 'GET /v1/me/builds/{id}/versions',
    myBuildVersion: 'GET /v1/me/builds/{id}/versions/{version}',
    myBuildRestore: 'POST /v1/me/builds/{id}/restore',
    myTrash: 'GET /v1/me/trash',
    myTrashItem: 'GET|DELETE /v1/me/trash/{id}',
  };
}
