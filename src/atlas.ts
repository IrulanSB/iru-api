/**
 * Backend-native Atlas submissions, anonymous ballots, content filter gate,
 * Turnstile verification, admin API and D1-backed caching (v4.0.0).
 *
 * D1 is the source of truth for all writes. KV is only a read cache for the
 * pending/approved feeds and is written at most once per cache key per
 * KV_WRITE_MIN_INTERVAL_MS (unless an admin explicitly rebuilds the cache),
 * keeping usage far below the free 1,000 KV writes/day limit.
 */
import {
  KV_RETENTION_SECONDS,
  PREVIEW_LIMITS,
  buildPendingPreview,
  boundText,
  isFreshTimestamp,
  isRecord,
  jsonResponse,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type Env,
  type KVNamespaceLike,
} from './core';
import {
  SUBMISSION_TEXT_LIMITS,
  collectSubmissionFilterFields,
  filterContent,
  type FilterReasonCode,
} from './filter';

// ---------------------------------------------------------------------------
// Constants + types
// ---------------------------------------------------------------------------

export const SUBMISSION_STATUSES = [
  'pending',
  'in_review',
  'approved',
  'needs_changes',
  'declined',
] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

export const ADMIN_QUEUE_FILTERS = [
  'pending',
  'in_review',
  'review',
  'held',
  'needs_changes',
  'declined',
  'approved',
  'all',
] as const;
export type AdminQueueFilter = (typeof ADMIN_QUEUE_FILTERS)[number];

/** Public submission feed statuses accepted by GET /v1/atlas/submissions?status=. */
export const PUBLIC_FEED_STATUSES = ['approved', 'in_review', 'pending', 'declined', 'needs_changes'] as const;

export const IN_APP_REACTIONS = [
  'heart',
  'laugh',
  'hooray',
  'confused',
  'rocket',
  'eyes',
] as const;
export type InAppReaction = (typeof IN_APP_REACTIONS)[number];

export const TURNSTILE_VERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const SUBMISSIONS_PENDING_KV_KEY = 'v1:atlas:submissions:pending';
export const SUBMISSIONS_APPROVED_KV_KEY = 'v1:atlas:submissions:approved';
export const CACHE_META_PENDING_KEY = 'submissions_pending';
export const CACHE_META_APPROVED_KEY = 'submissions_approved';
/** Minimum gap between automatic KV cache writes per key (10 min => <=144/day/key). */
export const KV_WRITE_MIN_INTERVAL_MS = 10 * 60 * 1000;

export const SUBMISSION_BODY_MAX_BYTES = 160 * 1024;
export const BUILD_MAX_BYTES = 131072;
export const VOTE_BODY_MAX_BYTES = 4 * 1024;
export const ADMIN_PATCH_BODY_MAX_BYTES = 64 * 1024;

export const RATE_LIMITS = {
  submitShort: { limit: 10, windowSeconds: 600 },
  submitDay: { limit: 60, windowSeconds: 86400 },
  voteIpHour: { limit: 120, windowSeconds: 3600 },
  voteFirstShort: { limit: 10, windowSeconds: 600 },
  voteFirstDay: { limit: 30, windowSeconds: 86400 },
  voteBallotHour: { limit: 60, windowSeconds: 3600 },
  adminAuthFail: { limit: 20, windowSeconds: 900 },
} as const;

export interface SubmissionRow {
  id: string;
  build_hash: string;
  build_json: string;
  title: string;
  credit: string;
  era: string;
  summary: string;
  strategy: string;
  extras_json: string;
  tags_json: string;
  evidence_json: string | null;
  status: SubmissionStatus;
  reviewer_note: string | null;
  supersedes: string | null;
  revision_number: number;
  revision_history_json: string;
  held: number;
  filter_reason_codes: string;
  slug: string | null;
  reviewer: string | null;
  reviewed_at: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
  // Added by migration 0003 (optional so 0001-only test databases still type-check).
  owner_user_id?: string | null;
  meta_json?: string;
}

type VoteValue = 'up' | 'down';

interface VoteCounts {
  up: number;
  down: number;
  reactions: Record<InAppReaction, number>;
}

export interface VoteBallotState {
  vote: VoteValue | null;
  reaction: InAppReaction | null;
}

export interface VoteSummaryEntry {
  id: string;
  up: number;
  down: number;
  heart: number;
  laugh: number;
  hooray: number;
  confused: number;
  rocket: number;
  eyes: number;
  reactions: Record<InAppReaction, number>;
  total: number;
  net: number;
  capturedAt: string;
  stale: boolean;
  ballot?: VoteBallotState;
  error?: string;
}

export interface AtlasContext {
  env: Env;
  db: D1DatabaseLike;
  kv?: KVNamespaceLike;
  corsOrigin: string | null;
  ttlSeconds: number;
  repoFull: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function charLen(value: string): number {
  return [...value].length;
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function containsUnsupportedControl(value: string): boolean {
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value);
}

export function getAtlasDb(env: Env | undefined): D1DatabaseLike | undefined {
  const db = env?.ATLAS_DB as unknown;
  if (db && typeof db === 'object' && typeof (db as D1DatabaseLike).prepare === 'function') {
    return db as D1DatabaseLike;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Crypto helpers (Web Crypto: Workers + Node)
// ---------------------------------------------------------------------------

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return new Uint8Array(signature);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomHex(byteCount = 16): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string comparison (compares SHA-256 digests in an XOR loop). */
export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [da, db] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  if (da.length !== db.length) return false;
  let diff = 0;
  for (let i = 0; i < da.length; i += 1) {
    diff |= da.charCodeAt(i) ^ db.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeBuildHash(build: unknown): Promise<string> {
  return sha256Hex(stableStringify(stripBuildForHash(build)));
}

const BUILD_ROOT_HASH_STRIP = new Set([
  'id',
  'name',
  'createdAt',
  'updatedAt',
  'dataVersion',
  'notes',
]);

/** Mirrors pipeline/approve_submission.py strip_build_for_hash. */
export function stripBuildForHash(value: unknown, root = true): unknown {
  if (Array.isArray(value)) return value.map((item) => stripBuildForHash(item, false));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'id') continue;
      if (root && BUILD_ROOT_HASH_STRIP.has(key)) continue;
      out[key] = stripBuildForHash(value[key], false);
    }
    return out;
  }
  return value;
}

/** Deterministic JSON serialization with recursively sorted object keys. */
export function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`;
  }
  if (isRecord(value)) {
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

// ---------------------------------------------------------------------------
// Anonymous ballot tokens (HMAC signed, no PII)
// ---------------------------------------------------------------------------

const BALLOT_TOKEN_VERSION = 'v1';
const BALLOT_ID_RE = /^[a-f0-9]{16,64}$/;

export function getBallotSecret(env: Env): string | undefined {
  return (
    nonEmptyString(env.BALLOT_SECRET) ??
    nonEmptyString(env.ADMIN_TOKEN) ??
    nonEmptyString(env.TURNSTILE_SECRET)
  );
}

export async function createBallotToken(ballotId: string, secret: string): Promise<string> {
  const sig = base64UrlEncode(await hmacSha256(secret, `${BALLOT_TOKEN_VERSION}.${ballotId}`));
  return `${BALLOT_TOKEN_VERSION}.${ballotId}.${sig}`;
}

export async function verifyBallotToken(
  token: unknown,
  secret: string,
): Promise<string | null> {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 500) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== BALLOT_TOKEN_VERSION) return null;
  const [, ballotId, providedSig] = parts;
  if (!BALLOT_ID_RE.test(ballotId)) return null;
  const expectedSig = base64UrlEncode(
    await hmacSha256(secret, `${BALLOT_TOKEN_VERSION}.${ballotId}`),
  );
  if (!(await timingSafeEqualString(providedSig, expectedSig))) return null;
  return ballotId;
}

export function generateBallotId(): string {
  return randomHex(16);
}

export function generateSubmissionId(): string {
  return `sub_${randomHex(10)}`;
}

// ---------------------------------------------------------------------------
// Turnstile verification
// ---------------------------------------------------------------------------

export interface TurnstileResult {
  ok: boolean;
  errorCodes: string[];
}

const TURNSTILE_ERROR_CODE_RE = /^[a-z0-9_-]{1,64}$/;
const TURNSTILE_VERIFY_TIMEOUT_MS = 8000;

/** Filters siteverify error codes to a small safe allowlist alphabet before returning/logging. */
export function sanitizeTurnstileErrorCodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (!TURNSTILE_ERROR_CODE_RE.test(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
    if (out.length >= 10) break;
  }
  return out;
}

function logTurnstileFailure(errorCodes: string[]): void {
  try {
    // Only sanitized error codes are logged — never the token, secret or raw response.
    console.error('[iru-api] turnstile siteverify failed', { errorCodes });
  } catch {
    // Logging must never break verification.
  }
}

export async function verifyTurnstileToken(
  secret: string,
  token: string,
  remoteIp?: string,
): Promise<TurnstileResult> {
  if (!secret || typeof token !== 'string' || !token.trim()) {
    return { ok: false, errorCodes: ['missing-input-response'] };
  }
  const trimmed = token.trim();
  if (trimmed.length > 4096) return { ok: false, errorCodes: ['invalid-input-response'] };
  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', trimmed);
  if (remoteIp && remoteIp !== '0.0.0.0') form.set('remoteip', remoteIp);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TURNSTILE_VERIFY_TIMEOUT_MS);
  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errorCodes = [`http_${response.status}`];
      logTurnstileFailure(errorCodes);
      return { ok: false, errorCodes };
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      const errorCodes = ['invalid-response'];
      logTurnstileFailure(errorCodes);
      return { ok: false, errorCodes };
    }
    if (!isRecord(data) || data.success !== true) {
      const rawCodes = isRecord(data) ? data['error-codes'] : undefined;
      const errorCodes = sanitizeTurnstileErrorCodes(rawCodes);
      logTurnstileFailure(errorCodes);
      return { ok: false, errorCodes };
    }
    return { ok: true, errorCodes: [] };
  } catch {
    const errorCodes = ['network_error'];
    logTurnstileFailure(errorCodes);
    return { ok: false, errorCodes };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Admin auth (constant-time)
// ---------------------------------------------------------------------------

export type AdminAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string; message: string; retryAfter?: number };

export async function verifyAdminRequest(
  request: Request,
  env: Env,
  db?: D1DatabaseLike,
  nowMs: number = Date.now(),
): Promise<AdminAuthResult> {
  const adminToken = nonEmptyString(env.ADMIN_TOKEN);
  if (!adminToken) {
    return {
      ok: false,
      status: 503,
      error: 'admin_unavailable',
      message: 'Admin API is not configured.',
    };
  }
  const authHeader = request.headers.get('authorization') ?? '';
  let provided = '';
  const bearer = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (bearer) provided = bearer[1].trim();
  if (!provided) provided = (request.headers.get('x-admin-token') ?? '').trim();
  if (provided && (await timingSafeEqualString(provided, adminToken))) {
    return { ok: true };
  }
  // Failed auth attempts are rate-limited per IP (hashed in D1, never stored raw).
  // Valid tokens are checked first so a blocked IP can still authenticate normally.
  if (db) {
    const limit = await consumeRateLimits(
      db,
      adminToken,
      [
        {
          bucket: 'admin-auth-fail',
          limit: RATE_LIMITS.adminAuthFail.limit,
          windowSeconds: RATE_LIMITS.adminAuthFail.windowSeconds,
          subject: getClientIp(request),
        },
      ],
      nowMs,
    );
    if (!limit.ok) {
      return {
        ok: false,
        status: 429,
        error: 'rate_limited',
        message: 'Too many failed admin authorization attempts. Try again later.',
        retryAfter: limit.retryAfter,
      };
    }
  }
  return {
    ok: false,
    status: 401,
    error: 'unauthorized',
    message: 'Admin authorization is required.',
  };
}

// ---------------------------------------------------------------------------
// Request helpers + rate limits
// ---------------------------------------------------------------------------

export function getClientIp(request: Request): string {
  const direct = request.headers.get('cf-connecting-ip');
  if (direct && direct.trim()) return direct.trim().slice(0, 64);
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded && forwarded.trim()) return forwarded.split(',')[0].trim().slice(0, 64);
  return '0.0.0.0';
}

export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string; message: string }
> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength) > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: 'payload_too_large',
      message: 'Request body is too large.',
    };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, status: 400, error: 'invalid_json', message: 'Request body could not be read.' };
  }
  if (utf8Length(text) > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: 'payload_too_large',
      message: 'Request body is too large.',
    };
  }
  if (!text.trim()) {
    return { ok: false, status: 400, error: 'invalid_json', message: 'Request body must be JSON.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'invalid_json', message: 'Request body must be valid JSON.' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, status: 400, error: 'invalid_json', message: 'Request body must be a JSON object.' };
  }
  return { ok: true, body: parsed };
}

export interface RateLimitRule {
  bucket: string;
  limit: number;
  windowSeconds: number;
  subject: string;
}

export async function consumeRateLimits(
  db: D1DatabaseLike,
  secret: string,
  rules: RateLimitRule[],
  nowMs: number,
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  for (const rule of rules) {
    const subjectHash = (await sha256Hex(`${secret}:${rule.bucket}:${rule.subject}`)).slice(0, 32);
    const windowMs = rule.windowSeconds * 1000;
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    const expiresAt = windowStart + windowMs;
    const key = `${rule.bucket}:${subjectHash}:${windowStart}`;
    let count = 1;
    try {
      const row = await db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, window_start, count, expires_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET count = rate_limits.count + 1
           RETURNING count`,
        )
        .bind(key, windowStart, expiresAt)
        .first<{ count: number }>();
      count = typeof row?.count === 'number' ? row.count : 1;
    } catch {
      // If the counter write fails, fail open rather than dropping all writes;
      // Turnstile still protects the endpoint.
      continue;
    }
    if (count > rule.limit) {
      const retryAfter = Math.max(1, Math.ceil((expiresAt - nowMs) / 1000));
      return { ok: false, retryAfter };
    }
  }
  return { ok: true };
}

export function rateLimitedResponse(retryAfter: number, corsOrigin: string | null): Response {
  return jsonResponse(
    {
      ok: false,
      error: 'rate_limited',
      message: 'Too many requests. Please try again later.',
      retryAfter,
    },
    { status: 429, corsOrigin, extraHeaders: { 'Retry-After': String(retryAfter) } },
  );
}

// ---------------------------------------------------------------------------
// Submission payload validation
// ---------------------------------------------------------------------------

export const OPTIONAL_TEXT_KEYS = [
  'turnOrder',
  'macros',
  'statPriorities',
  'matchups',
  'weakness',
  'whenToUse',
  'gate',
  'mandatory',
  'anointNotes',
  'relicNotes',
  'changelog',
] as const;

export const META_ALLOWED_KEYS = new Set<string>([
  'title',
  'credit',
  'era',
  'stage',
  'summary',
  'strategy',
  ...OPTIONAL_TEXT_KEYS,
  'contentWarnings',
  'tags',
  'realmDepth',
  'rd',
  'supersedes',
  'experimental',
  'plannerUrl',
  'sourceUrl',
  'specName',
]);

const SUPERSEDES_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SUPERSEDES_SUB_RE = /^sub_[a-z0-9]{6,40}$/;

export interface NormalizedSubmissionMeta {
  title: string;
  credit: string;
  era: string;
  summary: string;
  strategy: string;
  tags: string[];
  extras: Record<string, unknown>;
  supersedes: string | null;
}

export interface SubmissionPayload {
  build: Record<string, unknown>;
  meta: NormalizedSubmissionMeta;
  turnstileToken: string;
}

export type SubmissionPayloadResult =
  | { ok: true; value: SubmissionPayload }
  | { ok: false; fieldErrors: Record<string, string> };

export function validateSubmissionPayload(body: Record<string, unknown>): SubmissionPayloadResult {
  const fieldErrors: Record<string, string> = {};
  const rawContent = isRecord(body.content) ? body.content : null;
  const metaSource = isRecord(body.meta)
    ? body.meta
    : rawContent ?? {};
  if (!isRecord(body.meta) && !rawContent) {
    fieldErrors.meta = 'meta object is required.';
  }
  const buildSource = body.build ?? rawContent?.build;
  if (!isRecord(buildSource)) {
    fieldErrors.build = 'build object is required.';
  }

  // Unknown meta keys are rejected so private/internal data cannot be smuggled in.
  for (const key of Object.keys(metaSource)) {
    if (!META_ALLOWED_KEYS.has(key)) {
      fieldErrors[`meta.${key}`] = 'Unknown field.';
    }
  }

  const requireText = (
    key: string,
    maxLength: number,
    opts: { singleLine?: boolean } = {},
  ): string => {
    const raw = metaSource[key];
    if (typeof raw !== 'string') {
      fieldErrors[`meta.${key}`] = 'Must be a string.';
      return '';
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      fieldErrors[`meta.${key}`] = 'Is required.';
      return '';
    }
    if (charLen(trimmed) > maxLength) {
      fieldErrors[`meta.${key}`] = `Must be at most ${maxLength} characters.`;
      return '';
    }
    if (opts.singleLine && /[\r\n]/.test(trimmed)) {
      fieldErrors[`meta.${key}`] = 'Must be a single line.';
      return '';
    }
    if (containsUnsupportedControl(trimmed)) {
      fieldErrors[`meta.${key}`] = 'Contains unsupported control characters.';
      return '';
    }
    return trimmed;
  };

  const title = requireText('title', SUBMISSION_TEXT_LIMITS.title, { singleLine: true });
  const credit = requireText('credit', SUBMISSION_TEXT_LIMITS.credit, { singleLine: true });
  // Accept either meta.era or meta.stage (legacy form field name).
  if (metaSource.era === undefined && metaSource.stage !== undefined) {
    metaSource.era = metaSource.stage;
  }
  const era = requireText('era', SUBMISSION_TEXT_LIMITS.era, { singleLine: true });
  const summary = requireText('summary', SUBMISSION_TEXT_LIMITS.summary);
  const strategy = requireText('strategy', SUBMISSION_TEXT_LIMITS.strategy);

  const extras: Record<string, unknown> = {};
  for (const key of OPTIONAL_TEXT_KEYS) {
    const raw = metaSource[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      fieldErrors[`meta.${key}`] = 'Must be a string.';
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const max = SUBMISSION_TEXT_LIMITS[key] ?? 2000;
    if (charLen(trimmed) > max) {
      fieldErrors[`meta.${key}`] = `Must be at most ${max} characters.`;
      continue;
    }
    if (containsUnsupportedControl(trimmed)) {
      fieldErrors[`meta.${key}`] = 'Contains unsupported control characters.';
      continue;
    }
    extras[key] = trimmed;
  }

  // Tags
  let tags: string[] = [];
  if (metaSource.tags !== undefined) {
    if (!Array.isArray(metaSource.tags)) {
      fieldErrors['meta.tags'] = 'Must be an array of strings.';
    } else if (metaSource.tags.length > 4) {
      fieldErrors['meta.tags'] = 'Must have at most 4 tags.';
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < metaSource.tags.length; i += 1) {
        const raw = metaSource.tags[i];
        if (typeof raw !== 'string') {
          fieldErrors[`meta.tags[${i}]`] = 'Must be a string.';
          continue;
        }
        const tag = raw.trim();
        if (!tag || charLen(tag) > SUBMISSION_TEXT_LIMITS.tag) {
          fieldErrors[`meta.tags[${i}]`] = 'Tag must be 1 to 40 characters.';
          continue;
        }
        if (seen.has(tag.toLowerCase())) {
          fieldErrors[`meta.tags[${i}]`] = 'Duplicate tag.';
          continue;
        }
        seen.add(tag.toLowerCase());
        tags.push(tag);
      }
    }
  }

  // Content warnings
  if (metaSource.contentWarnings !== undefined) {
    const raw = metaSource.contentWarnings;
    if (!Array.isArray(raw)) {
      fieldErrors['meta.contentWarnings'] = 'Must be an array of strings.';
    } else if (raw.length > 10) {
      fieldErrors['meta.contentWarnings'] = 'Must have at most 10 entries.';
    } else {
      const warnings: string[] = [];
      raw.forEach((item, index) => {
        if (typeof item !== 'string') {
          fieldErrors[`meta.contentWarnings[${index}]`] = 'Must be a string.';
          return;
        }
        const trimmed = item.trim();
        if (!trimmed || charLen(trimmed) > SUBMISSION_TEXT_LIMITS.contentWarning) {
          fieldErrors[`meta.contentWarnings[${index}]`] = 'Must be 1 to 200 characters.';
          return;
        }
        warnings.push(trimmed);
      });
      if (warnings.length > 0) extras.contentWarnings = warnings;
    }
  }

  // Realm depth
  const rawRd = metaSource.realmDepth !== undefined ? metaSource.realmDepth : metaSource.rd;
  let realmDepth: number | null = null;
  if (rawRd !== undefined && rawRd !== null) {
    if (
      typeof rawRd !== 'number' ||
      !Number.isInteger(rawRd) ||
      rawRd < 1 ||
      rawRd > 600
    ) {
      fieldErrors['meta.realmDepth'] = 'Must be null or a whole number 1..600.';
    } else {
      realmDepth = rawRd;
    }
  }
  if (realmDepth !== null) extras.realmDepth = realmDepth;

  if (metaSource.experimental !== undefined) {
    if (typeof metaSource.experimental !== 'boolean') {
      fieldErrors['meta.experimental'] = 'Must be a boolean.';
    } else if (metaSource.experimental) {
      extras.experimental = true;
    }
  }

  for (const key of ['plannerUrl', 'sourceUrl'] as const) {
    const raw = metaSource[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      fieldErrors[`meta.${key}`] = 'Must be a string or null.';
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (charLen(trimmed) > 500) {
      fieldErrors[`meta.${key}`] = 'Must be at most 500 characters.';
      continue;
    }
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        fieldErrors[`meta.${key}`] = 'Must be an http(s) URL.';
        continue;
      }
    } catch {
      fieldErrors[`meta.${key}`] = 'Must be a valid URL.';
      continue;
    }
    extras[key] = trimmed;
  }

  if (metaSource.specName !== undefined) {
    if (typeof metaSource.specName !== 'string' || charLen(metaSource.specName.trim()) > 80) {
      fieldErrors['meta.specName'] = 'Must be a string of at most 80 characters.';
    } else if (metaSource.specName.trim()) {
      extras.specName = metaSource.specName.trim();
    }
  }

  // Supersedes link
  const rawSupersedes =
    body.supersedes !== undefined && body.supersedes !== null
      ? body.supersedes
      : metaSource.supersedes;
  let supersedes: string | null = null;
  if (rawSupersedes !== undefined && rawSupersedes !== null && rawSupersedes !== '') {
    if (typeof rawSupersedes !== 'string') {
      fieldErrors.supersedes = 'Must be a string or null.';
    } else {
      const trimmed = rawSupersedes.trim();
      if (
        !trimmed ||
        trimmed.length > 120 ||
        !(SUPERSEDES_SLUG_RE.test(trimmed) || SUPERSEDES_SUB_RE.test(trimmed))
      ) {
        fieldErrors.supersedes = 'Must be a lowercase kebab-case slug or sub_<id> submissionId.';
      } else {
        supersedes = trimmed;
      }
    }
  }

  // Turnstile token
  const rawToken =
    body.turnstileToken ?? body.turnstile_token ?? body['cf-turnstile-response'];
  let turnstileToken = '';
  if (rawToken !== undefined && rawToken !== null) {
    if (typeof rawToken !== 'string') {
      fieldErrors.turnstileToken = 'Must be a string.';
    } else if (rawToken.length > 4096) {
      fieldErrors.turnstileToken = 'Is too long.';
    } else {
      turnstileToken = rawToken.trim();
    }
  }

  // Build validation: structural/schema checks only. Siralim build-rule blockers and
  // warnings (duplicate signature creatures, over-capacity gems, invalid fusions, an
  // unset/null specialization, bad relics/artifacts/traits, etc.) are intentionally
  // accepted and stored intact so the owner/reviewer can triage them in the admin console.
  let build: Record<string, unknown> = {};
  if (isRecord(buildSource)) {
    build = buildSource;
    const party = build.party;
    if (!Array.isArray(party) || party.length < 1 || party.length > 6) {
      fieldErrors['build.party'] = 'Must be an array of 1 to 6 party slots.';
    } else {
      party.forEach((slot, index) => {
        if (!isRecord(slot)) {
          fieldErrors[`build.party[${index}]`] = 'Must be an object.';
          return;
        }
        if (slot.creatureId !== undefined && slot.creatureId !== null) {
          if (typeof slot.creatureId !== 'string' || charLen(slot.creatureId) > 120) {
            fieldErrors[`build.party[${index}].creatureId`] = 'Must be a string or null.';
          }
        }
        if (slot.fusionId !== undefined && slot.fusionId !== null) {
          if (typeof slot.fusionId !== 'string' || charLen(slot.fusionId) > 120) {
            fieldErrors[`build.party[${index}].fusionId`] = 'Must be a string or null.';
          }
        }
        if (slot.notes !== undefined) {
          if (typeof slot.notes !== 'string' || charLen(slot.notes) > SUBMISSION_TEXT_LIMITS.slotNotes) {
            fieldErrors[`build.party[${index}].notes`] = 'Must be a string of at most 500 characters.';
          } else if (containsUnsupportedControl(slot.notes)) {
            fieldErrors[`build.party[${index}].notes`] = 'Contains unsupported control characters.';
          }
        }
        if (isRecord(slot.nether) && slot.nether.note !== undefined) {
          const note = slot.nether.note;
          if (typeof note !== 'string' || charLen(note) > SUBMISSION_TEXT_LIMITS.slotNotes) {
            fieldErrors[`build.party[${index}].nether.note`] = 'Must be a string of at most 500 characters.';
          } else if (containsUnsupportedControl(note)) {
            fieldErrors[`build.party[${index}].nether.note`] = 'Contains unsupported control characters.';
          }
        }
      });
    }
    // `specializationId` is nullable in the canonical Atlas build shape (a build with no
    // specialization chosen is an info/warning-level rule issue, not a malformed payload).
    // The key must still be present and be null or a non-empty string of at most 120 chars.
    if (build.specializationId !== null) {
      if (
        typeof build.specializationId !== 'string' ||
        !build.specializationId.trim() ||
        charLen(build.specializationId.trim()) > 120
      ) {
        fieldErrors['build.specializationId'] = 'Must be null or a non-empty string of at most 120 characters.';
      }
    }
    if (build.name !== undefined) {
      if (typeof build.name !== 'string' || charLen(build.name) > 120) {
        fieldErrors['build.name'] = 'Must be a string of at most 120 characters.';
      }
    }
    if (build.notes !== undefined) {
      if (typeof build.notes !== 'string' || charLen(build.notes) > SUBMISSION_TEXT_LIMITS.buildNotes) {
        fieldErrors['build.notes'] = 'Must be a string of at most 2000 characters.';
      } else if (containsUnsupportedControl(build.notes)) {
        fieldErrors['build.notes'] = 'Contains unsupported control characters.';
      }
    }
    let serializedSize = 0;
    try {
      serializedSize = utf8Length(JSON.stringify(build));
    } catch {
      serializedSize = Infinity;
    }
    if (serializedSize > BUILD_MAX_BYTES) {
      fieldErrors.build = 'Build is too large (max 131072 bytes).';
    }
  }

  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return {
    ok: true,
    value: {
      build,
      meta: { title, credit, era, summary, strategy, tags, extras, supersedes },
      turnstileToken,
    },
  };
}

// ---------------------------------------------------------------------------
// Row parsing + public/admin serializers
// ---------------------------------------------------------------------------

export function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseExtras(row: { extras_json: string }): Record<string, unknown> {
  const parsed = parseJsonValue<unknown>(row.extras_json, {});
  return isRecord(parsed) ? parsed : {};
}

export function parseTags(row: { tags_json: string }): string[] {
  const parsed = parseJsonValue<unknown>(row.tags_json, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

export function parseReasonCodes(row: { filter_reason_codes: string }): string[] {
  const parsed = parseJsonValue<unknown>(row.filter_reason_codes, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

export function parseRevisionHistory(row: { revision_history_json: string }): Record<string, unknown>[] {
  const parsed = parseJsonValue<unknown>(row.revision_history_json, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is Record<string, unknown> => isRecord(item));
}

interface RowMetaSource {
  title: string;
  credit: string;
  era: string;
  summary: string;
  strategy: string;
  extras_json: string;
  tags_json: string;
  supersedes?: string | null;
}

export function rowMeta(row: RowMetaSource): Record<string, unknown> {
  const extras = parseExtras(row);
  const tags = parseTags(row);
  const meta: Record<string, unknown> = {
    title: row.title,
    credit: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
  };
  if (tags.length > 0) meta.tags = tags;
  for (const key of OPTIONAL_TEXT_KEYS) {
    if (typeof extras[key] === 'string' && extras[key]) meta[key] = extras[key];
  }
  if (Array.isArray(extras.contentWarnings)) meta.contentWarnings = extras.contentWarnings;
  if (typeof extras.realmDepth === 'number') {
    meta.realmDepth = extras.realmDepth;
    meta.rd = extras.realmDepth;
  }
  if (typeof extras.experimental === 'boolean') meta.experimental = extras.experimental;
  if (typeof extras.plannerUrl === 'string') meta.plannerUrl = extras.plannerUrl;
  if (typeof extras.sourceUrl === 'string') meta.sourceUrl = extras.sourceUrl;
  if (typeof extras.specName === 'string') meta.specName = extras.specName;
  if (row.supersedes) meta.supersedes = row.supersedes;
  if (typeof extras.issueNumber === 'number') meta.issueNumber = extras.issueNumber;
  return meta;
}

interface RowPreviewSource {
  id: string;
  title: string;
  credit: string;
  era: string;
  summary: string;
  strategy: string;
  extras_json: string;
  tags_json: string;
  build_json: string;
  created_at: string;
}

export function rowPreview(row: RowPreviewSource): Record<string, unknown> {
  const extras = parseExtras(row);
  const build = parseJsonValue<unknown>(row.build_json, null);
  const content: Record<string, unknown> = {
    title: row.title,
    credit: row.credit,
    stage: row.era,
    rd: typeof extras.realmDepth === 'number' ? extras.realmDepth : null,
    tags: parseTags(row),
    summary: row.summary,
    strategy: row.strategy,
    experimental: extras.experimental === true,
    build: isRecord(build) ? build : undefined,
  };
  for (const key of OPTIONAL_TEXT_KEYS) {
    if (typeof extras[key] === 'string' && extras[key]) content[key] = extras[key];
  }
  if (Array.isArray(extras.contentWarnings)) content.contentWarnings = extras.contentWarnings;
  if (typeof extras.specName === 'string') content.specName = extras.specName;
  const preview = buildPendingPreview({
    format: 'siralim-atlas-submission',
    formatVersion: 2,
    submissionId: row.id,
    submittedAt: row.created_at,
    content,
  });
  return preview ? (preview as unknown as Record<string, unknown>) : {};
}

function voteCountsFromMap(counts: VoteCounts | undefined): VoteCounts {
  return (
    counts ?? {
      up: 0,
      down: 0,
      reactions: { heart: 0, laugh: 0, hooray: 0, confused: 0, rocket: 0, eyes: 0 },
    }
  );
}

export function buildVoteSummaryEntry(
  id: string,
  counts: VoteCounts | undefined,
  capturedAt: string,
  opts: { ballot?: VoteBallotState; error?: string } = {},
): VoteSummaryEntry {
  const c = voteCountsFromMap(counts);
  const reactions = { ...c.reactions };
  const total =
    c.up + c.down + IN_APP_REACTIONS.reduce((sum, key) => sum + (reactions[key] ?? 0), 0);
  const entry: VoteSummaryEntry = {
    id,
    up: c.up,
    down: c.down,
    heart: reactions.heart,
    laugh: reactions.laugh,
    hooray: reactions.hooray,
    confused: reactions.confused,
    rocket: reactions.rocket,
    eyes: reactions.eyes,
    reactions,
    total,
    net: c.up - c.down,
    capturedAt,
    stale: false,
  };
  if (opts.ballot) entry.ballot = opts.ballot;
  if (opts.error) entry.error = opts.error;
  return entry;
}

function publicDetailFromRow(
  row: SubmissionRow,
  votes: VoteSummaryEntry,
  opts: { includeBuild: boolean },
): Record<string, unknown> {
  const extras = parseExtras(row);
  const meta = rowMeta(row);
  const build = parseJsonValue<unknown>(row.build_json, null);
  const evidence = parseJsonValue<unknown>(row.evidence_json, null);
  const history = parseRevisionHistory(row);
  const out: Record<string, unknown> = {
    id: row.id,
    submissionId: row.id,
    status: row.status,
    title: row.title,
    credit: row.credit,
    author: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    tags: parseTags(row),
    meta,
    preview: rowPreview(row),
    votes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision_number,
  };
  if (typeof extras.realmDepth === 'number') {
    out.realmDepth = extras.realmDepth;
    out.rd = extras.realmDepth;
  }
  if (row.slug) out.slug = row.slug;
  if (opts.includeBuild && build !== null) out.build = build;
  if (row.status === 'approved') out.publishedRevision = row.revision_number;
  if (row.supersedes) out.supersedes = row.supersedes;
  if (history.length > 0) out.revisionHistory = history;
  if (evidence !== null) out.evidence = evidence;
  if (row.status !== 'pending' && row.status !== 'in_review') {
    if (row.reviewer_note) out.reviewerNote = row.reviewer_note;
    if (row.reviewer) out.reviewer = row.reviewer;
    if (row.reviewed_at) out.reviewedAt = row.reviewed_at;
    if (row.approved_at) out.approvedAt = row.approved_at;
  } else if (row.approved_at) {
    // Should not normally happen; keep approved timestamp out of unreviewed rows.
  }
  return out;
}

function publicPendingItem(row: SubmissionRow, votes: VoteSummaryEntry): Record<string, unknown> {
  const extras = parseExtras(row);
  const item: Record<string, unknown> = {
    id: row.id,
    submissionId: row.id,
    title: row.title,
    credit: row.credit,
    author: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    tags: parseTags(row),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision_number,
    votes,
    preview: rowPreview(row),
  };
  if (typeof extras.realmDepth === 'number') {
    item.realmDepth = extras.realmDepth;
    item.rd = extras.realmDepth;
  }
  if (row.supersedes) item.supersedes = row.supersedes;
  return item;
}

export function adminSummaryFromRow(
  row: SubmissionRow,
  votes: VoteSummaryEntry,
): Record<string, unknown> {
  return {
    id: row.id,
    buildHash: row.build_hash,
    status: row.status,
    held: row.held === 1,
    filterReasonCodes: parseReasonCodes(row),
    title: row.title,
    credit: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    tags: parseTags(row),
    meta: rowMeta(row),
    preview: rowPreview(row),
    reviewerNote: row.reviewer_note,
    reviewer: row.reviewer,
    slug: row.slug,
    supersedes: row.supersedes,
    revisionNumber: row.revision_number,
    revisionHistory: parseRevisionHistory(row),
    evidence: parseJsonValue<unknown>(row.evidence_json, null),
    votes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewedAt: row.reviewed_at,
    approvedAt: row.approved_at,
  };
}

export function adminDetailFromRow(
  row: SubmissionRow,
  votes: VoteSummaryEntry,
): Record<string, unknown> {
  const base = adminSummaryFromRow(row, votes);
  base.build = parseJsonValue<unknown>(row.build_json, null);
  base.extras = parseExtras(row);
  base.preview = rowPreview(row);
  return base;
}

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------

const ALL_REACTIONS_ZERO = (): Record<InAppReaction, number> => ({
  heart: 0,
  laugh: 0,
  hooray: 0,
  confused: 0,
  rocket: 0,
  eyes: 0,
});

function emptyVoteCounts(): VoteCounts {
  return { up: 0, down: 0, reactions: ALL_REACTIONS_ZERO() };
}

async function dbFirst<T>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T | null> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  return await stmt.first<T>();
}

async function dbAll<T>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T[]> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const result = await stmt.all<T>();
  return Array.isArray(result?.results) ? result.results : [];
}

async function dbRun(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<void> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  await stmt.run();
}

async function dbBatch(db: D1DatabaseLike, statements: D1PreparedStatementLike[]): Promise<void> {
  if (statements.length === 0) return;
  await db.batch(statements);
}

export async function loadSubmissionById(db: D1DatabaseLike, id: string): Promise<SubmissionRow | null> {
  return await dbFirst<SubmissionRow>(db, 'SELECT * FROM submissions WHERE id = ?', id);
}

export async function loadSubmissionByIdOrSlug(
  db: D1DatabaseLike,
  idOrSlug: string,
): Promise<SubmissionRow | null> {
  const byId = await loadSubmissionById(db, idOrSlug);
  if (byId) return byId;
  // Prefer the newest approved row when a revision reuses a slug.
  return await dbFirst<SubmissionRow>(
    db,
    `SELECT * FROM submissions WHERE slug = ?
     ORDER BY CASE WHEN status = 'approved' THEN 0 ELSE 1 END,
              COALESCE(approved_at, updated_at, created_at) DESC, id DESC
     LIMIT 1`,
    idOrSlug,
  );
}

async function loadVoteCountsMap(
  db: D1DatabaseLike,
  ids: readonly string[],
): Promise<Map<string, VoteCounts>> {
  const map = new Map<string, VoteCounts>();
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  for (const id of unique) map.set(id, emptyVoteCounts());
  const CHUNK = 80;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const voteRows = await dbAll<{ submission_id: string; value: string; c: number }>(
      db,
      `SELECT submission_id, value, COUNT(*) AS c FROM votes WHERE submission_id IN (${placeholders}) GROUP BY submission_id, value`,
      ...chunk,
    );
    for (const row of voteRows) {
      const entry = map.get(row.submission_id);
      if (!entry) continue;
      const count = Number(row.c) || 0;
      if (row.value === 'up') entry.up = count;
      else if (row.value === 'down') entry.down = count;
    }
    const reactionRows = await dbAll<{ submission_id: string; reaction: string; c: number }>(
      db,
      `SELECT submission_id, reaction, COUNT(*) AS c FROM reactions WHERE submission_id IN (${placeholders}) GROUP BY submission_id, reaction`,
      ...chunk,
    );
    for (const row of reactionRows) {
      const entry = map.get(row.submission_id);
      if (!entry) continue;
      if ((IN_APP_REACTIONS as readonly string[]).includes(row.reaction)) {
        entry.reactions[row.reaction as InAppReaction] = Number(row.c) || 0;
      }
    }
  }
  return map;
}

async function loadBallotStatesForIds(
  db: D1DatabaseLike,
  ballotId: string,
  ids: readonly string[],
): Promise<Map<string, VoteBallotState>> {
  const map = new Map<string, VoteBallotState>();
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  if (!ballotId || unique.length === 0) return map;
  for (const id of unique) map.set(id, { vote: null, reaction: null });
  const CHUNK = 40;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const voteRows = await dbAll<{ submission_id: string; value: string }>(
      db,
      `SELECT submission_id, value FROM votes WHERE ballot_id = ? AND submission_id IN (${placeholders})`,
      ballotId,
      ...chunk,
    );
    for (const row of voteRows) {
      const state = map.get(row.submission_id);
      if (state && (row.value === 'up' || row.value === 'down')) state.vote = row.value;
    }
    const reactionRows = await dbAll<{ submission_id: string; reaction: string }>(
      db,
      `SELECT submission_id, reaction FROM reactions WHERE ballot_id = ? AND submission_id IN (${placeholders})`,
      ballotId,
      ...chunk,
    );
    for (const row of reactionRows) {
      const state = map.get(row.submission_id);
      if (state && (IN_APP_REACTIONS as readonly string[]).includes(row.reaction)) {
        state.reaction = row.reaction as InAppReaction;
      }
    }
  }
  return map;
}

async function loadBallotStateForSubmission(
  db: D1DatabaseLike,
  ballotId: string,
  submissionId: string,
): Promise<VoteBallotState> {
  const result: VoteBallotState = { vote: null, reaction: null };
  if (!ballotId) return result;
  const voteRow = await dbFirst<{ value: string }>(
    db,
    'SELECT value FROM votes WHERE submission_id = ? AND ballot_id = ?',
    submissionId,
    ballotId,
  );
  if (voteRow && (voteRow.value === 'up' || voteRow.value === 'down')) {
    result.vote = voteRow.value;
  }
  const reactionRow = await dbFirst<{ reaction: string }>(
    db,
    'SELECT reaction FROM reactions WHERE submission_id = ? AND ballot_id = ?',
    submissionId,
    ballotId,
  );
  if (
    reactionRow &&
    (IN_APP_REACTIONS as readonly string[]).includes(reactionRow.reaction)
  ) {
    result.reaction = reactionRow.reaction as InAppReaction;
  }
  return result;
}

export async function makeVoteEntriesForRows(
  db: D1DatabaseLike,
  rows: readonly SubmissionRow[],
  capturedAt: string,
  opts: { ballotId?: string | null } = {},
): Promise<Map<string, VoteSummaryEntry>> {
  const ids = rows.map((row) => row.id);
  const counts = await loadVoteCountsMap(db, ids);
  const ballots = opts.ballotId
    ? await loadBallotStatesForIds(db, opts.ballotId, ids)
    : new Map<string, VoteBallotState>();
  const out = new Map<string, VoteSummaryEntry>();
  for (const row of rows) {
    const ballot = ballots.get(row.id);
    out.set(
      row.id,
      buildVoteSummaryEntry(row.id, counts.get(row.id), capturedAt, ballot ? { ballot } : {}),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cache version metadata + KV read cache (D1 owns writes)
// ---------------------------------------------------------------------------

export async function bumpCacheVersion(
  db: D1DatabaseLike,
  metaKey: string,
  nowIso: string,
): Promise<void> {
  try {
    await dbRun(
      db,
      `INSERT INTO cache_meta (key, version, updated_at, last_kv_write_at)
       VALUES (?, 1, ?, 0)
       ON CONFLICT(key) DO UPDATE SET
         version = cache_meta.version + 1,
         updated_at = excluded.updated_at,
         last_kv_write_at = 0`,
      metaKey,
      nowIso,
    );
  } catch {
    // Cache version metadata is an optimization; never fail a committed write on it.
  }
}

const LIST_CACHE_KV_KEYS: Record<string, string> = {
  [CACHE_META_PENDING_KEY]: SUBMISSIONS_PENDING_KV_KEY,
  [CACHE_META_APPROVED_KEY]: SUBMISSIONS_APPROVED_KV_KEY,
};

/**
 * Invalidates the D1-backed public list caches after any content mutation:
 * bumps the D1 cache version (so old KV envelopes are ignored), resets the
 * throttle timestamp for an immediate fresh write on the next read, and
 * best-effort deletes the stale KV documents.
 */
export async function invalidateListCaches(
  db: D1DatabaseLike,
  keys: readonly string[],
  nowIso: string,
  kv?: KVNamespaceLike,
): Promise<void> {
  for (const key of keys) {
    await bumpCacheVersion(db, key, nowIso);
    const kvKey = LIST_CACHE_KV_KEYS[key];
    if (kvKey && kv && typeof kv.delete === 'function') {
      try {
        await kv.delete(kvKey);
      } catch {
        // Best-effort: the cache version bump already makes the old doc unreadable.
      }
    }
  }
}

interface CacheMetaRow {
  version: number;
  updated_at: string;
  last_kv_write_at: number;
}

async function readCacheMeta(
  db: D1DatabaseLike,
  metaKey: string,
): Promise<{ version: number; lastKvWriteAt: number }> {
  try {
    const row = await dbFirst<CacheMetaRow>(
      db,
      'SELECT version, updated_at, last_kv_write_at FROM cache_meta WHERE key = ?',
      metaKey,
    );
    return {
      version: typeof row?.version === 'number' ? row.version : 1,
      lastKvWriteAt: typeof row?.last_kv_write_at === 'number' ? row.last_kv_write_at : 0,
    };
  } catch {
    return { version: 1, lastKvWriteAt: 0 };
  }
}

interface CacheEnvelope<T> {
  version: 1;
  cacheVersion: number;
  capturedAt: string;
  data: { items: T[] };
}

function parseCacheEnvelope<T>(
  raw: string | null,
  expectedVersion: number,
  nowMs: number,
  ttlSeconds: number,
  parseItem: (value: unknown) => T | null,
): CacheEnvelope<T> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (parsed.cacheVersion !== expectedVersion) return null;
  const capturedAt = typeof parsed.capturedAt === 'string' ? parsed.capturedAt : '';
  if (!isFreshTimestamp(capturedAt, nowMs, ttlSeconds)) return null;
  if (!isRecord(parsed.data) || !Array.isArray(parsed.data.items)) return null;
  const items: T[] = [];
  for (const rawItem of parsed.data.items) {
    const item = parseItem(rawItem);
    if (item === null) return null;
    items.push(item);
  }
  return {
    version: 1,
    cacheVersion: expectedVersion,
    capturedAt,
    data: { items },
  };
}

async function kvGet(kv: KVNamespaceLike | undefined, key: string): Promise<string | null> {
  if (!kv) return null;
  try {
    const value = await kv.get(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

async function kvPut(kv: KVNamespaceLike | undefined, key: string, value: string): Promise<boolean> {
  if (!kv) return false;
  try {
    await kv.put(key, value, { expirationTtl: KV_RETENTION_SECONDS });
    return true;
  } catch {
    return false;
  }
}

async function markKvWrite(
  db: D1DatabaseLike,
  metaKey: string,
  version: number,
  nowIso: string,
  nowMs: number,
): Promise<void> {
  try {
    await dbRun(
      db,
      `INSERT INTO cache_meta (key, version, updated_at, last_kv_write_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET last_kv_write_at = excluded.last_kv_write_at`,
      metaKey,
      version,
      nowIso,
      nowMs,
    );
  } catch {
    // ignore
  }
}

interface ListCacheReadResult<T> {
  items: T[];
  cached: boolean;
  stale: boolean;
  capturedAt: string;
  kvWritten: boolean;
}

async function readThroughListCache<T>(
  ctx: AtlasContext,
  kind: 'pending' | 'approved',
  nowMs: number,
  refresh: boolean,
  loader: (nowIso: string) => Promise<T[]>,
  parseItem: (value: unknown) => T | null,
  forceKvWrite = false,
): Promise<ListCacheReadResult<T>> {
  const metaKey = kind === 'pending' ? CACHE_META_PENDING_KEY : CACHE_META_APPROVED_KEY;
  const kvKey = kind === 'pending' ? SUBMISSIONS_PENDING_KV_KEY : SUBMISSIONS_APPROVED_KV_KEY;
  const nowIso = new Date(nowMs).toISOString();
  const meta = await readCacheMeta(ctx.db, metaKey);
  if (!refresh && ctx.kv) {
    const raw = await kvGet(ctx.kv, kvKey);
    const cached = parseCacheEnvelope<T>(
      raw,
      meta.version,
      nowMs,
      ctx.ttlSeconds,
      parseItem,
    );
    if (cached) {
      return {
        items: cached.data.items,
        cached: true,
        stale: false,
        capturedAt: cached.capturedAt,
        kvWritten: false,
      };
    }
  }

  let items: T[];
  try {
    items = await loader(nowIso);
  } catch (error) {
    // D1 failed: try a stale KV document (shape-validated) before giving up.
    const raw = await kvGet(ctx.kv, kvKey);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (
          isRecord(parsed) &&
          parsed.version === 1 &&
          isRecord(parsed.data) &&
          Array.isArray(parsed.data.items)
        ) {
          const fallback: T[] = [];
          let valid = true;
          for (const rawItem of parsed.data.items) {
            const item = parseItem(rawItem);
            if (item === null) {
              valid = false;
              break;
            }
            fallback.push(item);
          }
          if (valid) {
            return {
              items: fallback,
              cached: true,
              stale: true,
              capturedAt:
                typeof parsed.capturedAt === 'string' ? parsed.capturedAt : '',
              kvWritten: false,
            };
          }
        }
      } catch {
        // fall through to rethrow
      }
    }
    throw error;
  }

  let kvWritten = false;
  const canWriteKv =
    !!ctx.kv && (forceKvWrite || nowMs - meta.lastKvWriteAt >= KV_WRITE_MIN_INTERVAL_MS);
  if (canWriteKv) {
    const envelope: CacheEnvelope<T> = {
      version: 1,
      cacheVersion: meta.version,
      capturedAt: nowIso,
      data: { items },
    };
    const wrote = await kvPut(ctx.kv, kvKey, JSON.stringify(envelope));
    if (wrote) {
      kvWritten = true;
      await markKvWrite(ctx.db, metaKey, meta.version, nowIso, nowMs);
    }
  }
  return { items, cached: false, stale: false, capturedAt: nowIso, kvWritten };
}

function parsePublicItem(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !value.id) return null;
  if (!isRecord(value.votes)) return null;
  return value;
}

async function loadPendingItems(ctx: AtlasContext, nowIso: string): Promise<Record<string, unknown>[]> {
  const rows = await dbAll<SubmissionRow>(
    ctx.db,
    `SELECT * FROM submissions WHERE status IN ('pending', 'in_review')
     ORDER BY created_at DESC, id DESC LIMIT 100`,
  );
  const voteEntries = await makeVoteEntriesForRows(ctx.db, rows, nowIso);
  return rows.map((row) =>
    publicPendingItem(row, voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso)),
  );
}

/** Newest approved row wins when a revision reuses a slug. */
function dedupeApprovedRows(rows: SubmissionRow[]): SubmissionRow[] {
  const seenSlugs = new Set<string>();
  const out: SubmissionRow[] = [];
  for (const row of rows) {
    const slug = typeof row.slug === 'string' ? row.slug.trim() : '';
    if (slug) {
      if (seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
    }
    out.push(row);
  }
  return out;
}

async function loadDetailItemsByStatus(
  ctx: AtlasContext,
  statuses: readonly SubmissionStatus[],
  nowIso: string,
  orderBy: string,
  options: { includeBuild?: boolean; dedupeSlugs?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  if (statuses.length === 0) return [];
  const placeholders = statuses.map(() => '?').join(',');
  const rows = await dbAll<SubmissionRow>(
    ctx.db,
    `SELECT * FROM submissions WHERE status IN (${placeholders})
     ORDER BY ${orderBy} LIMIT 100`,
    ...statuses,
  );
  const finalRows = options.dedupeSlugs ? dedupeApprovedRows(rows) : rows;
  const voteEntries = await makeVoteEntriesForRows(ctx.db, finalRows, nowIso);
  return finalRows.map((row) =>
    publicDetailFromRow(
      row,
      voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso),
      { includeBuild: options.includeBuild !== false },
    ),
  );
}

async function loadApprovedItems(ctx: AtlasContext, nowIso: string): Promise<Record<string, unknown>[]> {
  return loadDetailItemsByStatus(
    ctx,
    ['approved'],
    nowIso,
    'COALESCE(approved_at, updated_at) DESC, id DESC',
    { includeBuild: true, dedupeSlugs: true },
  );
}

// ---------------------------------------------------------------------------
// GET /v1/atlas/pending + public status feeds
// ---------------------------------------------------------------------------

export async function handleAtlasPending(
  request: Request,
  ctx: AtlasContext,
): Promise<Response> {
  const url = new URL(request.url);
  const refresh = ['1', 'true'].includes((url.searchParams.get('refresh') ?? '').trim().toLowerCase());
  const nowMs = Date.now();
  const result = await readThroughListCache<Record<string, unknown>>(
    ctx,
    'pending',
    nowMs,
    refresh,
    (nowIso) => loadPendingItems(ctx, nowIso),
    parsePublicItem,
  );
  return jsonResponse(
    {
      ok: true,
      generatedAt: new Date(nowMs).toISOString(),
      cached: result.cached,
      stale: result.stale,
      ttlSeconds: ctx.ttlSeconds,
      repo: ctx.repoFull,
      capturedAt: result.capturedAt,
      pending: result.items,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

export async function handleAtlasApprovedFeed(
  request: Request,
  ctx: AtlasContext,
  statusParamOverride?: string | null,
): Promise<Response> {
  const url = new URL(request.url);
  const rawStatus = (statusParamOverride ?? url.searchParams.get('status') ?? 'approved')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  // Friendly aliases stay truthful: published => approved, rejected => declined.
  const requested =
    rawStatus === 'published' ? 'approved' : rawStatus === 'rejected' ? 'declined' : rawStatus;
  if (!requested || !(PUBLIC_FEED_STATUSES as readonly string[]).includes(requested)) {
    return jsonResponse(
      {
        ok: false,
        error: 'invalid_status',
        message: 'status must be one of: approved, in_review, declined, needs_changes.',
      },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }
  const refresh = ['1', 'true'].includes((url.searchParams.get('refresh') ?? '').trim().toLowerCase());
  const nowMs = Date.now();
  const generatedAt = new Date(nowMs).toISOString();

  // Public "in review" feed = pending + in_review only (never declined, needs_changes or approved).
  // Uses the same read-through cache and preview-only item shape as GET /v1/atlas/pending.
  if (requested === 'pending' || requested === 'in_review') {
    const result = await readThroughListCache<Record<string, unknown>>(
      ctx,
      'pending',
      nowMs,
      refresh,
      (nowIso) => loadPendingItems(ctx, nowIso),
      parsePublicItem,
    );
    return jsonResponse(
      {
        ok: true,
        status: 'in_review',
        generatedAt,
        cached: result.cached,
        stale: result.stale,
        ttlSeconds: ctx.ttlSeconds,
        repo: ctx.repoFull,
        capturedAt: result.capturedAt,
        submissions: result.items,
        count: result.items.length,
      },
      { corsOrigin: ctx.corsOrigin },
    );
  }

  if (requested === 'approved') {
    const result = await readThroughListCache<Record<string, unknown>>(
      ctx,
      'approved',
      nowMs,
      refresh,
      (nowIso) => loadApprovedItems(ctx, nowIso),
      parsePublicItem,
    );
    return jsonResponse(
      {
        ok: true,
        status: 'approved',
        generatedAt,
        cached: result.cached,
        stale: result.stale,
        ttlSeconds: ctx.ttlSeconds,
        repo: ctx.repoFull,
        capturedAt: result.capturedAt,
        submissions: result.items,
        count: result.items.length,
      },
      { corsOrigin: ctx.corsOrigin },
    );
  }

  // Declined / needs_changes: public rows (no admin-only fields, preview instead of full build),
  // queried live from D1 so they are never mixed with the pending/in-review feed.
  const statuses: SubmissionStatus[] = requested === 'declined' ? ['declined'] : ['needs_changes'];
  const items = await loadDetailItemsByStatus(
    ctx,
    statuses,
    generatedAt,
    'COALESCE(reviewed_at, updated_at, created_at) DESC, id DESC',
    { includeBuild: false },
  );
  return jsonResponse(
    {
      ok: true,
      status: requested,
      generatedAt,
      cached: false,
      stale: false,
      ttlSeconds: ctx.ttlSeconds,
      repo: ctx.repoFull,
      capturedAt: generatedAt,
      submissions: items,
      count: items.length,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

// ---------------------------------------------------------------------------
// POST /v1/atlas/submissions
// ---------------------------------------------------------------------------

export async function handleAtlasSubmissionCreate(
  request: Request,
  ctx: AtlasContext,
  ownerUserId: string | null = null,
): Promise<Response> {
  const turnstileSecret = nonEmptyString(ctx.env.TURNSTILE_SECRET);
  if (!turnstileSecret) {
    return jsonResponse(
      {
        ok: false,
        error: 'turnstile_unavailable',
        message: 'Submission verification is temporarily unavailable.',
      },
      { status: 503, corsOrigin: ctx.corsOrigin },
    );
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ip = getClientIp(request);
  const rateSecret = nonEmptyString(ctx.env.ADMIN_TOKEN) ?? 'iru-api-rate-limit';
  const ipLimit = await consumeRateLimits(
    ctx.db,
    rateSecret,
    [
      { bucket: 'submit-10m', limit: RATE_LIMITS.submitShort.limit, windowSeconds: RATE_LIMITS.submitShort.windowSeconds, subject: ip },
      { bucket: 'submit-1d', limit: RATE_LIMITS.submitDay.limit, windowSeconds: RATE_LIMITS.submitDay.windowSeconds, subject: ip },
    ],
    nowMs,
  );
  if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfter, ctx.corsOrigin);

  const parsedBody = await readJsonBody(request, SUBMISSION_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return jsonResponse(
      { ok: false, error: parsedBody.error, message: parsedBody.message },
      { status: parsedBody.status, corsOrigin: ctx.corsOrigin },
    );
  }
  const validation = validateSubmissionPayload(parsedBody.body);
  if (!validation.ok) {
    return jsonResponse(
      {
        ok: false,
        error: 'invalid_submission',
        message: 'Submission payload is invalid.',
        fieldErrors: validation.fieldErrors,
      },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }
  const payload = validation.value;

  // Turnstile verification (public write endpoint).
  const turnstile = await verifyTurnstileToken(
    turnstileSecret,
    payload.turnstileToken,
    ip,
  );
  if (!turnstile.ok) {
    return jsonResponse(
      {
        ok: false,
        error: 'turnstile_failed',
        message: 'Human verification failed. Please try again.',
      },
      { status: 403, corsOrigin: ctx.corsOrigin },
    );
  }

  // Duplicate build hash check (UNIQUE constraint is the final guard).
  const buildHash = await computeBuildHash(payload.build);
  const duplicate = await dbFirst<{ id: string; status: string }>(
    ctx.db,
    'SELECT id, status FROM submissions WHERE build_hash = ?',
    buildHash,
  );
  if (duplicate) {
    return jsonResponse(
      {
        ok: false,
        error: 'duplicate_submission',
        reasonCode: 'duplicate_build',
        message: 'This build has already been submitted.',
      },
      { status: 409, corsOrigin: ctx.corsOrigin },
    );
  }

  // Deterministic content-quality filter over every free-text field.
  const filterFields = collectSubmissionFilterFields(
    {
      title: payload.meta.title,
      credit: payload.meta.credit,
      era: payload.meta.era,
      summary: payload.meta.summary,
      strategy: payload.meta.strategy,
      ...payload.meta.extras,
      tags: payload.meta.tags,
    },
    payload.build,
  );
  const filterResult = filterContent(filterFields);
  if (filterResult.reject) {
    // Generic error: never echo the matched term, field or internal reason code.
    return jsonResponse(
      {
        ok: false,
        error: 'content_rejected',
        reasonCode: 'content_policy',
        message: 'Submission could not be accepted because it did not pass content checks.',
      },
      { status: 422, corsOrigin: ctx.corsOrigin },
    );
  }
  const held = filterResult.held;
  const status: SubmissionStatus = held ? 'in_review' : 'pending';
  const reasonCodes: FilterReasonCode[] = filterResult.reasonCodes;

  // Revision linkage when superseding an existing submission.
  let revisionNumber = 1;
  let revisionHistory: Record<string, unknown>[] = [];
  if (payload.meta.supersedes) {
    const target = await loadSubmissionByIdOrSlug(ctx.db, payload.meta.supersedes);
    if (target) {
      revisionNumber = Math.max(1, (Number(target.revision_number) || 1) + 1);
      revisionHistory = parseRevisionHistory(target);
      revisionHistory.push({
        revision: Number(target.revision_number) || 1,
        submissionId: target.id,
        ...(target.approved_at ? { approvedAt: target.approved_at } : {}),
        ...(target.supersedes ? { supersedes: target.supersedes } : {}),
        title: target.title.slice(0, 120),
      });
      if (revisionHistory.length > 20) revisionHistory = revisionHistory.slice(-20);
    }
  }

  const id = generateSubmissionId();
  const tagsJson = JSON.stringify(payload.meta.tags);
  const extrasJson = JSON.stringify(payload.meta.extras);
  const buildJson = JSON.stringify(payload.build);
  const historyJson = JSON.stringify(revisionHistory);
  try {
    if (ownerUserId) {
      // Owned submission (validated bearer session): migration 0003 columns.
      const metaJson = JSON.stringify(
        rowMeta({
          title: payload.meta.title,
          credit: payload.meta.credit,
          era: payload.meta.era,
          summary: payload.meta.summary,
          strategy: payload.meta.strategy,
          extras_json: extrasJson,
          tags_json: tagsJson,
          supersedes: payload.meta.supersedes,
        }),
      );
      await dbRun(
        ctx.db,
        `INSERT INTO submissions (
           id, build_hash, build_json, title, credit, era, summary, strategy,
           extras_json, tags_json, evidence_json, status, reviewer_note, supersedes,
           revision_number, revision_history_json, held, filter_reason_codes,
           slug, reviewer, reviewed_at, approved_at, created_at, updated_at,
           owner_user_id, meta_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
        id,
        buildHash,
        buildJson,
        payload.meta.title,
        payload.meta.credit,
        payload.meta.era,
        payload.meta.summary,
        payload.meta.strategy,
        extrasJson,
        tagsJson,
        status,
        payload.meta.supersedes,
        revisionNumber,
        historyJson,
        held ? 1 : 0,
        JSON.stringify(reasonCodes),
        nowIso,
        nowIso,
        ownerUserId,
        metaJson,
      );
    } else {
      // Guest/anonymous submission: original 0001-compatible INSERT (owner stays NULL).
      await dbRun(
        ctx.db,
        `INSERT INTO submissions (
           id, build_hash, build_json, title, credit, era, summary, strategy,
           extras_json, tags_json, evidence_json, status, reviewer_note, supersedes,
           revision_number, revision_history_json, held, filter_reason_codes,
           slug, reviewer, reviewed_at, approved_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
        id,
        buildHash,
        buildJson,
        payload.meta.title,
        payload.meta.credit,
        payload.meta.era,
        payload.meta.summary,
        payload.meta.strategy,
        extrasJson,
        tagsJson,
        status,
        payload.meta.supersedes,
        revisionNumber,
        historyJson,
        held ? 1 : 0,
        JSON.stringify(reasonCodes),
        nowIso,
        nowIso,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique|constraint/i.test(message)) {
      return jsonResponse(
        {
          ok: false,
          error: 'duplicate_submission',
          reasonCode: 'duplicate_build',
          message: 'This build has already been submitted.',
        },
        { status: 409, corsOrigin: ctx.corsOrigin },
      );
    }
    throw error;
  }

  await invalidateListCaches(ctx.db, [CACHE_META_PENDING_KEY], nowIso, ctx.kv);
  const row = await loadSubmissionById(ctx.db, id);
  if (!row) {
    return jsonResponse(
      { ok: false, error: 'internal_error', message: 'Submission could not be loaded.' },
      { status: 500, corsOrigin: ctx.corsOrigin },
    );
  }
  const votes = buildVoteSummaryEntry(row.id, undefined, nowIso);
  const detail = publicDetailFromRow(row, votes, { includeBuild: true });
  return jsonResponse({ ok: true, submission: detail }, { status: 201, corsOrigin: ctx.corsOrigin });
}

// ---------------------------------------------------------------------------
// GET /v1/atlas/submissions/:id
// ---------------------------------------------------------------------------

export async function handleAtlasSubmissionDetail(
  request: Request,
  ctx: AtlasContext,
  id: string,
): Promise<Response> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const row = await loadSubmissionByIdOrSlug(ctx.db, id);
  if (!row) {
    return jsonResponse(
      { ok: false, error: 'submission_not_found', message: 'Submission not found.' },
      { status: 404, corsOrigin: ctx.corsOrigin },
    );
  }
  const voteEntries = await makeVoteEntriesForRows(ctx.db, [row], nowIso);
  const detail = publicDetailFromRow(
    row,
    voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso),
    { includeBuild: true },
  );
  return jsonResponse(
    {
      ok: true,
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: ctx.ttlSeconds,
      submission: detail,
      ...detail,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

// ---------------------------------------------------------------------------
// Votes / reactions
// ---------------------------------------------------------------------------

function extractBallotTokenFromRequest(request: Request, url?: URL): string | null {
  const params = url ?? new URL(request.url);
  const queryToken =
    params.searchParams.get('ballotToken') ?? params.searchParams.get('ballot_token');
  if (queryToken && queryToken.trim()) return queryToken.trim();
  const header = request.headers.get('x-ballot-token');
  return header && header.trim() ? header.trim() : null;
}

function ballotTokenFromBody(body: Record<string, unknown>): string | null {
  const raw = body.ballotToken ?? body.ballot_token;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export async function handleAtlasVotesByIds(
  request: Request,
  ctx: AtlasContext,
): Promise<Response> {
  const url = new URL(request.url);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rawIds = url.searchParams.getAll('ids').join(',');
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of rawIds.split(',')) {
    const id = part.trim();
    if (!id) continue;
    if (id.length > 120 || !/^[A-Za-z0-9_.:-]+$/.test(id)) {
      return jsonResponse(
        { ok: false, error: 'invalid_ids', message: 'Submission ids are invalid.' },
        { status: 400, corsOrigin: ctx.corsOrigin },
      );
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > 100) {
      return jsonResponse(
        { ok: false, error: 'invalid_ids', message: 'At most 100 ids may be requested.' },
        { status: 400, corsOrigin: ctx.corsOrigin },
      );
    }
  }
  if (ids.length === 0) {
    return jsonResponse(
      { ok: false, error: 'invalid_ids', message: 'At least one id is required.' },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }

  const ballotSecret = getBallotSecret(ctx.env);
  const rawToken = extractBallotTokenFromRequest(request, url);
  const ballotId =
    rawToken && ballotSecret ? await verifyBallotToken(rawToken, ballotSecret) : null;

  // Resolve ids (also accept slug lookups).
  const rows: SubmissionRow[] = [];
  const missing = new Set<string>(ids);
  const placeholders = ids.map(() => '?').join(',');
  const byId = await dbAll<SubmissionRow>(
    ctx.db,
    `SELECT * FROM submissions WHERE id IN (${placeholders})`,
    ...ids,
  );
  for (const row of byId) {
    rows.push(row);
    missing.delete(row.id);
    missing.delete(row.slug ?? '');
  }
  // Any leftover ids might be slugs.
  for (const leftover of [...missing]) {
    if (leftover.startsWith('sub_')) continue;
    const row = await dbFirst<SubmissionRow>(
      ctx.db,
      'SELECT * FROM submissions WHERE slug = ? LIMIT 1',
      leftover,
    );
    if (row) {
      rows.push(row);
      missing.delete(leftover);
    }
  }

  const counts = await loadVoteCountsMap(
    ctx.db,
    rows.map((row) => row.id),
  );
  const ballots = ballotId
    ? await loadBallotStatesForIds(
        ctx.db,
        ballotId,
        rows.map((row) => row.id),
      )
    : new Map<string, VoteBallotState>();

  const votes: Record<string, VoteSummaryEntry> = {};
  const idToRow = new Map<string, SubmissionRow>();
  for (const row of rows) {
    idToRow.set(row.id, row);
    if (row.slug) idToRow.set(row.slug, row);
  }
  for (const id of ids) {
    const row = idToRow.get(id);
    if (!row) {
      votes[id] = buildVoteSummaryEntry(id, undefined, nowIso, { error: 'not_found' });
      continue;
    }
    const ballot = ballots.get(row.id);
    const entry = buildVoteSummaryEntry(row.id, counts.get(row.id), nowIso, ballot ? { ballot } : {});
    votes[id] = entry;
    if (entry.id !== id) votes[entry.id] = entry;
  }
  return jsonResponse(
    {
      ok: true,
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: ctx.ttlSeconds,
      votes,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

export async function handleAtlasVoteSummary(
  request: Request,
  ctx: AtlasContext,
  explicitId?: string,
): Promise<Response> {
  const url = new URL(request.url);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let ids: string[] = [];
  if (explicitId) {
    ids = [explicitId];
  } else {
    const rawIds = url.searchParams.getAll('ids').join(',');
    const rawId = url.searchParams.get('id');
    if (rawIds) ids.push(...rawIds.split(',').map((item) => item.trim()).filter(Boolean));
    if (rawId && rawId.trim()) ids.push(rawId.trim());
  }
  if (ids.length === 0) {
    return jsonResponse(
      { ok: false, error: 'invalid_ids', message: 'A submission id is required.' },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }
  if (ids.length > 100 || ids.some((id) => id.length > 120 || !/^[A-Za-z0-9_.:-]+$/.test(id))) {
    return jsonResponse(
      { ok: false, error: 'invalid_ids', message: 'Submission ids are invalid or too many.' },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }
  const ballotSecret = getBallotSecret(ctx.env);
  const rawToken = extractBallotTokenFromRequest(request, url);
  const ballotId =
    rawToken && ballotSecret ? await verifyBallotToken(rawToken, ballotSecret) : null;

  const rows = new Map<string, SubmissionRow>();
  for (const id of ids) {
    const row = await loadSubmissionByIdOrSlug(ctx.db, id);
    if (row) rows.set(row.id, row);
  }
  if (explicitId && rows.size === 0) {
    return jsonResponse(
      { ok: false, error: 'submission_not_found', message: 'Submission not found.' },
      { status: 404, corsOrigin: ctx.corsOrigin },
    );
  }
  const rowList = [...rows.values()];
  const counts = await loadVoteCountsMap(
    ctx.db,
    rowList.map((row) => row.id),
  );
  const ballots = ballotId
    ? await loadBallotStatesForIds(
        ctx.db,
        ballotId,
        rowList.map((row) => row.id),
      )
    : new Map<string, VoteBallotState>();

  const entriesById = new Map<string, VoteSummaryEntry>();
  for (const row of rowList) {
    const ballot = ballots.get(row.id);
    entriesById.set(
      row.id,
      buildVoteSummaryEntry(row.id, counts.get(row.id), nowIso, ballot ? { ballot } : {}),
    );
  }

  if (explicitId) {
    const row = rowList[0] ?? (await loadSubmissionByIdOrSlug(ctx.db, explicitId));
    if (!row) {
      return jsonResponse(
        { ok: false, error: 'submission_not_found', message: 'Submission not found.' },
        { status: 404, corsOrigin: ctx.corsOrigin },
      );
    }
    const entry = entriesById.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso);
    return jsonResponse(
      {
        ok: true,
        generatedAt: nowIso,
        id: row.id,
        votes: entry,
        summary: entry,
        ballot: entry.ballot ?? null,
      },
      { corsOrigin: ctx.corsOrigin },
    );
  }

  const votes: Record<string, VoteSummaryEntry> = {};
  for (const id of ids) {
    const row = rowList.find((item) => item.id === id || item.slug === id);
    if (!row) {
      votes[id] = buildVoteSummaryEntry(id, undefined, nowIso, { error: 'not_found' });
    } else {
      const entry = entriesById.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso);
      votes[id] = entry;
      if (entry.id !== id) votes[entry.id] = entry;
    }
  }
  return jsonResponse(
    {
      ok: true,
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: ctx.ttlSeconds,
      votes,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

export async function handleAtlasVote(
  request: Request,
  ctx: AtlasContext,
  submissionIdParam: string,
  mode: 'vote' | 'reaction' = 'vote',
): Promise<Response> {
  const turnstileSecret = nonEmptyString(ctx.env.TURNSTILE_SECRET);
  if (!turnstileSecret) {
    return jsonResponse(
      {
        ok: false,
        error: 'turnstile_unavailable',
        message: 'Voting is temporarily unavailable.',
      },
      { status: 503, corsOrigin: ctx.corsOrigin },
    );
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ip = getClientIp(request);
  const rateSecret = nonEmptyString(ctx.env.ADMIN_TOKEN) ?? 'iru-api-rate-limit';

  const parsedBody = await readJsonBody(request, VOTE_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return jsonResponse(
      { ok: false, error: parsedBody.error, message: parsedBody.message },
      { status: parsedBody.status, corsOrigin: ctx.corsOrigin },
    );
  }
  const body = parsedBody.body;

  // Validate vote/reaction fields before doing writes.
  let voteProvided = false;
  let voteValue: VoteValue | null = null;
  if (mode === 'vote' && Object.prototype.hasOwnProperty.call(body, 'vote')) {
    voteProvided = true;
    const rawVote = body.vote;
    if (rawVote === null || rawVote === undefined) voteValue = null;
    else if (typeof rawVote === 'string') {
      const normalized = rawVote.trim().toLowerCase();
      if (normalized === 'up' || normalized === '+1' || normalized === 'thumbsup') voteValue = 'up';
      else if (normalized === 'down' || normalized === '-1' || normalized === 'thumbsdown') {
        voteValue = 'down';
      } else if (normalized === '' || normalized === 'none' || normalized === 'clear') {
        voteValue = null;
      } else {
        return jsonResponse(
          { ok: false, error: 'invalid_vote', message: 'vote must be "up", "down", or null.' },
          { status: 400, corsOrigin: ctx.corsOrigin },
        );
      }
    } else {
      return jsonResponse(
        { ok: false, error: 'invalid_vote', message: 'vote must be "up", "down", or null.' },
        { status: 400, corsOrigin: ctx.corsOrigin },
      );
    }
  }

  let reactionProvided = false;
  let reactionValue: InAppReaction | null = null;
  if (Object.prototype.hasOwnProperty.call(body, 'reaction')) {
    reactionProvided = true;
    const rawReaction = body.reaction;
    if (rawReaction === null || rawReaction === undefined) reactionValue = null;
    else if (typeof rawReaction === 'string') {
      const normalized = rawReaction.trim().toLowerCase();
      if (!normalized || normalized === 'none' || normalized === 'clear') reactionValue = null;
      else if ((IN_APP_REACTIONS as readonly string[]).includes(normalized)) {
        reactionValue = normalized as InAppReaction;
      } else {
        return jsonResponse(
          {
            ok: false,
            error: 'invalid_reaction',
            message: 'reaction must be one of the supported emoji reactions or null.',
          },
          { status: 400, corsOrigin: ctx.corsOrigin },
        );
      }
    } else {
      return jsonResponse(
        {
          ok: false,
          error: 'invalid_reaction',
          message: 'reaction must be one of the supported emoji reactions or null.',
        },
        { status: 400, corsOrigin: ctx.corsOrigin },
      );
    }
  }

  if (mode === 'reaction' && !reactionProvided) {
    return jsonResponse(
      { ok: false, error: 'invalid_reaction', message: 'reaction is required.' },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }
  if (!voteProvided && !reactionProvided) {
    return jsonResponse(
      { ok: false, error: 'invalid_vote', message: 'Provide a vote or reaction.' },
      { status: 400, corsOrigin: ctx.corsOrigin },
    );
  }

  // Per-IP rate limit for every vote/reaction mutation.
  const ipLimit = await consumeRateLimits(
    ctx.db,
    rateSecret,
    [
      {
        bucket: 'vote-ip-1h',
        limit: RATE_LIMITS.voteIpHour.limit,
        windowSeconds: RATE_LIMITS.voteIpHour.windowSeconds,
        subject: ip,
      },
    ],
    nowMs,
  );
  if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfter, ctx.corsOrigin);

  const ballotSecret = getBallotSecret(ctx.env) ?? turnstileSecret;
  const rawBallotToken = ballotTokenFromBody(body);
  let ballotId: string | null = null;
  let newBallot = false;
  if (rawBallotToken) {
    ballotId = await verifyBallotToken(rawBallotToken, ballotSecret);
    if (!ballotId) {
      return jsonResponse(
        { ok: false, error: 'invalid_ballot', message: 'Ballot could not be verified.' },
        { status: 401, corsOrigin: ctx.corsOrigin },
      );
    }
    const ballotLimit = await consumeRateLimits(
      ctx.db,
      rateSecret,
      [
        {
          bucket: 'vote-ballot-1h',
          limit: RATE_LIMITS.voteBallotHour.limit,
          windowSeconds: RATE_LIMITS.voteBallotHour.windowSeconds,
          subject: ballotId,
        },
      ],
      nowMs,
    );
    if (!ballotLimit.ok) return rateLimitedResponse(ballotLimit.retryAfter, ctx.corsOrigin);
  } else {
    // First ballot requires a valid Turnstile token.
    const firstLimits = await consumeRateLimits(
      ctx.db,
      rateSecret,
      [
        {
          bucket: 'vote-first-10m',
          limit: RATE_LIMITS.voteFirstShort.limit,
          windowSeconds: RATE_LIMITS.voteFirstShort.windowSeconds,
          subject: ip,
        },
        {
          bucket: 'vote-first-1d',
          limit: RATE_LIMITS.voteFirstDay.limit,
          windowSeconds: RATE_LIMITS.voteFirstDay.windowSeconds,
          subject: ip,
        },
      ],
      nowMs,
    );
    if (!firstLimits.ok) return rateLimitedResponse(firstLimits.retryAfter, ctx.corsOrigin);
    const rawTurnstileToken =
      body.turnstileToken ?? body.turnstile_token ?? body['cf-turnstile-response'];
    const turnstileToken = typeof rawTurnstileToken === 'string' ? rawTurnstileToken : '';
    const turnstile = await verifyTurnstileToken(turnstileSecret, turnstileToken, ip);
    if (!turnstile.ok) {
      return jsonResponse(
        {
          ok: false,
          error: 'turnstile_failed',
          message: 'Human verification failed. Please try again.',
        },
        { status: 403, corsOrigin: ctx.corsOrigin },
      );
    }
    ballotId = generateBallotId();
    newBallot = true;
  }

  const row = await loadSubmissionByIdOrSlug(ctx.db, submissionIdParam);
  if (!row) {
    return jsonResponse(
      { ok: false, error: 'submission_not_found', message: 'Submission not found.' },
      { status: 404, corsOrigin: ctx.corsOrigin },
    );
  }
  if (row.status !== 'pending' && row.status !== 'in_review' && row.status !== 'approved') {
    return jsonResponse(
      { ok: false, error: 'submission_not_votable', message: 'This submission is not open for voting.' },
      { status: 409, corsOrigin: ctx.corsOrigin },
    );
  }

  const statements: D1PreparedStatementLike[] = [];
  if (voteProvided) {
    if (voteValue === null) {
      statements.push(
        ctx.db
          .prepare('DELETE FROM votes WHERE submission_id = ? AND ballot_id = ?')
          .bind(row.id, ballotId),
      );
    } else {
      statements.push(
        ctx.db
          .prepare(
            `INSERT INTO votes (submission_id, ballot_id, value, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(submission_id, ballot_id) DO UPDATE SET
               value = excluded.value, updated_at = excluded.updated_at`,
          )
          .bind(row.id, ballotId, voteValue, nowIso, nowIso),
      );
    }
  }
  if (reactionProvided) {
    if (reactionValue === null) {
      statements.push(
        ctx.db
          .prepare('DELETE FROM reactions WHERE submission_id = ? AND ballot_id = ?')
          .bind(row.id, ballotId),
      );
    } else {
      statements.push(
        ctx.db
          .prepare(
            `INSERT INTO reactions (submission_id, ballot_id, reaction, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(submission_id, ballot_id) DO UPDATE SET
               reaction = excluded.reaction, updated_at = excluded.updated_at`,
          )
          .bind(row.id, ballotId, reactionValue, nowIso, nowIso),
      );
    }
  }
  await dbBatch(ctx.db, statements);
  await invalidateListCaches(ctx.db, [CACHE_META_PENDING_KEY, CACHE_META_APPROVED_KEY], nowIso, ctx.kv);

  const counts = await loadVoteCountsMap(ctx.db, [row.id]);
  const ballot = await loadBallotStateForSubmission(ctx.db, ballotId, row.id);
  const entry = buildVoteSummaryEntry(row.id, counts.get(row.id), nowIso, { ballot });
  const ballotToken = await createBallotToken(ballotId, ballotSecret);
  return jsonResponse(
    {
      ok: true,
      id: row.id,
      ballotToken,
      ...(newBallot ? { newBallot: true } : {}),
      votes: entry,
      ballot,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

function adminJsonError(
  status: number,
  error: string,
  message: string,
  corsOrigin: string | null,
  fieldErrors?: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    { ok: false, error, message, ...(fieldErrors ? { fieldErrors } : {}) },
    {
      status,
      corsOrigin,
      extraHeaders: {
        ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        ...(extraHeaders ?? {}),
      },
    },
  );
}

function normalizeStatusValue(raw: unknown): SubmissionStatus | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase().replace(/-/g, '_');
  return (SUBMISSION_STATUSES as readonly string[]).includes(normalized)
    ? (normalized as SubmissionStatus)
    : null;
}

async function adminQueueCounts(db: D1DatabaseLike): Promise<Record<string, number>> {
  const counts: Record<string, number> = {
    pending: 0,
    in_review: 0,
    review: 0,
    approved: 0,
    needs_changes: 0,
    declined: 0,
    held: 0,
    all: 0,
  };
  const rows = await dbAll<{ status: string; c: number }>(
    db,
    'SELECT status, COUNT(*) AS c FROM submissions GROUP BY status',
  );
  for (const row of rows) {
    const count = Number(row.c) || 0;
    if (row.status in counts) counts[row.status] = count;
    counts.all += count;
  }
  counts.review = counts.pending + counts.in_review;
  const heldRow = await dbFirst<{ c: number }>(
    db,
    'SELECT COUNT(*) AS c FROM submissions WHERE held = 1',
  );
  counts.held = Number(heldRow?.c) || 0;
  return counts;
}

async function handleAdminQueue(
  request: Request,
  ctx: AtlasContext,
  url: URL,
): Promise<Response> {
  const requestedStatus = (url.searchParams.get('status') ?? 'all').trim().toLowerCase().replace(/-/g, '_');
  const rawStatus =
    requestedStatus === 'published'
      ? 'approved'
      : requestedStatus === 'rejected'
        ? 'declined'
        : requestedStatus;
  if (!(ADMIN_QUEUE_FILTERS as readonly string[]).includes(rawStatus)) {
    return adminJsonError(
      400,
      'invalid_status',
      `status must be one of: ${ADMIN_QUEUE_FILTERS.join(', ')}.`,
      ctx.corsOrigin,
    );
  }
  const statusFilter = rawStatus as AdminQueueFilter;
  const limitRaw = url.searchParams.get('limit');
  const offsetRaw = url.searchParams.get('offset');
  let limit = 50;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw.trim())) {
      return adminJsonError(400, 'invalid_limit', 'limit must be a positive integer.', ctx.corsOrigin);
    }
    limit = Math.min(200, Math.max(1, Number(limitRaw.trim())));
  }
  let offset = 0;
  if (offsetRaw !== null) {
    if (!/^\d+$/.test(offsetRaw.trim())) {
      return adminJsonError(400, 'invalid_offset', 'offset must be a non-negative integer.', ctx.corsOrigin);
    }
    offset = Math.min(100000, Number(offsetRaw.trim()));
  }

  let rows: SubmissionRow[];
  if (statusFilter === 'all') {
    rows = await dbAll<SubmissionRow>(
      ctx.db,
      'SELECT * FROM submissions ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
      limit,
      offset,
    );
  } else if (statusFilter === 'held') {
    rows = await dbAll<SubmissionRow>(
      ctx.db,
      'SELECT * FROM submissions WHERE held = 1 ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
      limit,
      offset,
    );
  } else if (statusFilter === 'review') {
    rows = await dbAll<SubmissionRow>(
      ctx.db,
      `SELECT * FROM submissions WHERE status IN ('pending', 'in_review')
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
  } else {
    rows = await dbAll<SubmissionRow>(
      ctx.db,
      'SELECT * FROM submissions WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
      statusFilter,
      limit,
      offset,
    );
  }
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const voteEntries = await makeVoteEntriesForRows(ctx.db, rows, new Date(nowMs).toISOString());
  const submissions = rows.map((row) =>
    adminSummaryFromRow(
      row,
      voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso),
    ),
  );
  const counts = await adminQueueCounts(ctx.db);
  return jsonResponse(
    {
      ok: true,
      status: statusFilter,
      generatedAt: nowIso,
      counts,
      submissions,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

async function handleAdminDetail(
  ctx: AtlasContext,
  id: string,
): Promise<Response> {
  const nowIso = new Date().toISOString();
  const row = await loadSubmissionByIdOrSlug(ctx.db, id);
  if (!row) {
    return adminJsonError(404, 'submission_not_found', 'Submission not found.', ctx.corsOrigin);
  }
  const voteEntries = await makeVoteEntriesForRows(ctx.db, [row], nowIso);
  const detail = adminDetailFromRow(
    row,
    voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso),
  );
  return jsonResponse({ ok: true, generatedAt: nowIso, submission: detail }, { corsOrigin: ctx.corsOrigin });
}

interface ParsedAdminPatch {
  updates: Record<string, unknown>;
  fieldErrors: Record<string, string>;
}

const ADMIN_PATCH_KEYS = new Set([
  'status',
  'title',
  'reviewer_note',
  'reviewerNote',
  'reviewer',
  'slug',
  'evidence',
  'revision_number',
  'revisionNumber',
  'revision_history',
  'revisionHistory',
  'supersedes',
  'held',
  'filter_reason_codes',
  'filterReasonCodes',
  'clear_filter_reasons',
]);

function parseAdminPatch(body: Record<string, unknown>): ParsedAdminPatch {
  const updates: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};
  const keys = Object.keys(body);
  if (keys.length === 0) {
    return { updates, fieldErrors: { _: 'At least one field is required.' } };
  }
  for (const key of keys) {
    if (!ADMIN_PATCH_KEYS.has(key)) {
      fieldErrors[key] = 'Unknown field.';
    }
  }
  if (fieldErrors._) return { updates, fieldErrors };

  if ('status' in body) {
    const status = normalizeStatusValue(body.status);
    if (!status) {
      fieldErrors.status = `Must be one of: ${SUBMISSION_STATUSES.join(', ')}.`;
    } else {
      updates.status = status;
    }
  }
  if ('title' in body) {
    const raw = body.title;
    if (typeof raw !== 'string') {
      fieldErrors.title = 'Must be a string.';
    } else {
      const trimmed = raw.trim();
      if (!trimmed) {
        fieldErrors.title = 'Is required.';
      } else if (charLen(trimmed) > SUBMISSION_TEXT_LIMITS.title) {
        fieldErrors.title = `Must be at most ${SUBMISSION_TEXT_LIMITS.title} characters.`;
      } else if (/[\r\n]/.test(trimmed)) {
        fieldErrors.title = 'Must be a single line.';
      } else if (containsUnsupportedControl(trimmed)) {
        fieldErrors.title = 'Contains unsupported control characters.';
      } else {
        updates.title = trimmed;
      }
    }
  }
  if ('reviewer_note' in body || 'reviewerNote' in body) {
    const raw = 'reviewer_note' in body ? body.reviewer_note : body.reviewerNote;
    if (raw === null) {
      updates.reviewer_note = null;
    } else if (typeof raw !== 'string') {
      fieldErrors.reviewer_note = 'Must be a string or null.';
    } else {
      const trimmed = raw.trim();
      if (charLen(trimmed) > 1000) {
        fieldErrors.reviewer_note = 'Must be at most 1000 characters.';
      } else if (containsUnsupportedControl(trimmed)) {
        fieldErrors.reviewer_note = 'Contains unsupported control characters.';
      } else {
        updates.reviewer_note = trimmed || null;
      }
    }
  }
  if ('reviewer' in body) {
    const raw = body.reviewer;
    if (raw === null) updates.reviewer = null;
    else if (typeof raw !== 'string' || !raw.trim() || charLen(raw.trim()) > 80 || /[\r\n]/.test(raw)) {
      fieldErrors.reviewer = 'Must be a single-line string of at most 80 characters or null.';
    } else {
      updates.reviewer = raw.trim();
    }
  }
  if ('slug' in body) {
    const raw = body.slug;
    if (raw === null) updates.slug = null;
    else if (
      typeof raw !== 'string' ||
      !raw.trim() ||
      raw.trim().length > 80 ||
      !SUPERSEDES_SLUG_RE.test(raw.trim())
    ) {
      fieldErrors.slug = 'Must be a lowercase kebab-case slug or null.';
    } else {
      updates.slug = raw.trim();
    }
  }
  if ('evidence' in body) {
    const raw = body.evidence;
    if (raw === null) updates.evidence_json = null;
    else if (!isRecord(raw)) fieldErrors.evidence = 'Must be an object or null.';
    else {
      let size = 0;
      try {
        size = utf8Length(JSON.stringify(raw));
      } catch {
        size = Infinity;
      }
      if (size > 8192) fieldErrors.evidence = 'Is too large (max 8192 bytes).';
      else updates.evidence_json = JSON.stringify(raw);
    }
  }
  if ('revision_number' in body || 'revisionNumber' in body) {
    const raw = 'revision_number' in body ? body.revision_number : body.revisionNumber;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1_000_000) {
      fieldErrors.revision_number = 'Must be a positive integer.';
    } else {
      updates.revision_number = raw;
    }
  }
  if ('revision_history' in body || 'revisionHistory' in body) {
    const raw = 'revision_history' in body ? body.revision_history : body.revisionHistory;
    if (raw === null) updates.revision_history_json = '[]';
    else if (!Array.isArray(raw) || raw.length > 20 || raw.some((item) => !isRecord(item))) {
      fieldErrors.revision_history = 'Must be an array of at most 20 revision objects or null.';
    } else {
      let size = 0;
      try {
        size = utf8Length(JSON.stringify(raw));
      } catch {
        size = Infinity;
      }
      if (size > 8192) fieldErrors.revision_history = 'Is too large (max 8192 bytes).';
      else updates.revision_history_json = JSON.stringify(raw);
    }
  }
  if ('supersedes' in body) {
    const raw = body.supersedes;
    if (raw === null) updates.supersedes = null;
    else if (
      typeof raw !== 'string' ||
      !raw.trim() ||
      raw.trim().length > 120 ||
      !(SUPERSEDES_SLUG_RE.test(raw.trim()) || SUPERSEDES_SUB_RE.test(raw.trim()))
    ) {
      fieldErrors.supersedes = 'Must be a slug, sub_<id>, or null.';
    } else {
      updates.supersedes = raw.trim();
    }
  }
  if ('held' in body) {
    if (typeof body.held !== 'boolean') fieldErrors.held = 'Must be a boolean.';
    else updates.held = body.held ? 1 : 0;
  }
  if ('clear_filter_reasons' in body) {
    if (typeof body.clear_filter_reasons !== 'boolean') {
      fieldErrors.clear_filter_reasons = 'Must be a boolean.';
    } else if (body.clear_filter_reasons) {
      updates.filter_reason_codes = '[]';
    }
  }
  if ('filter_reason_codes' in body || 'filterReasonCodes' in body) {
    const raw =
      'filter_reason_codes' in body ? body.filter_reason_codes : body.filterReasonCodes;
    if (!Array.isArray(raw) || raw.length > 20 || raw.some((item) => typeof item !== 'string' || item.length > 64)) {
      fieldErrors.filter_reason_codes = 'Must be an array of at most 20 short strings.';
    } else {
      updates.filter_reason_codes = JSON.stringify(raw);
    }
  }
  return { updates, fieldErrors };
}

/** Lowercase ASCII kebab-case slug from public text (mirrors pipeline/approve_submission.py). */
export function slugifySubmissionText(text: string, maxLen = 64): string {
  const ascii = (text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x00-\x7F]/g, '');
  let slug = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > maxLen) slug = slug.slice(0, maxLen).replace(/-+$/g, '');
  return slug;
}

export function generateSubmissionSlug(title: string, extras: Record<string, unknown> = {}): string {
  const specRaw = typeof extras.specName === 'string' ? extras.specName.trim() : '';
  const spec = specRaw && specRaw.toLowerCase() !== 'any specialization' ? specRaw : '';
  const base = slugifySubmissionText(spec ? `${spec} ${title}` : title, 64);
  return base || slugifySubmissionText(title, 64) || 'shared-build';
}

async function slugOwnedByOther(
  db: D1DatabaseLike,
  slug: string,
  excludeIds: readonly string[],
): Promise<boolean> {
  const owner = await dbFirst<SubmissionRow>(db, 'SELECT * FROM submissions WHERE slug = ? LIMIT 1', slug);
  if (!owner) return false;
  return !excludeIds.includes(owner.id);
}

async function uniqueGeneratedSlug(
  db: D1DatabaseLike,
  base: string,
  excludeIds: readonly string[],
): Promise<string> {
  if (!(await slugOwnedByOther(db, base, excludeIds))) return base;
  for (let n = 2; n < 100; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 64 - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!(await slugOwnedByOther(db, candidate, excludeIds))) return candidate;
  }
  return `${base.slice(0, 56).replace(/-+$/g, '')}-${randomHex(3)}`;
}

/**
 * Generates the published slug for a submission that has no slug yet when it is
 * approved (shared by admin PATCH and in-place revision approval). Reuses the
 * superseded submission's slug when free, otherwise derives a unique slug from
 * the title + extras (specName prefix).
 */
export async function resolveGeneratedApprovalSlug(
  db: D1DatabaseLike,
  existing: SubmissionRow,
  titleForSlug: string,
  extras: Record<string, unknown> = parseExtras(existing),
): Promise<string> {
  const excludeIds = [existing.id];
  let reused: string | null = null;
  const supersedesRef =
    typeof existing.supersedes === 'string' && existing.supersedes.trim()
      ? existing.supersedes.trim()
      : null;
  if (supersedesRef) {
    const target = await loadSubmissionByIdOrSlug(db, supersedesRef);
    if (target && target.id !== existing.id && typeof target.slug === 'string' && target.slug) {
      excludeIds.push(target.id);
      // Keep the published URL stable across revisions when the old slug is free for reuse.
      if (!(await slugOwnedByOther(db, target.slug, excludeIds))) reused = target.slug;
    }
  }
  if (reused) return reused;
  const base = generateSubmissionSlug(titleForSlug, extras);
  return await uniqueGeneratedSlug(db, base, excludeIds);
}

async function handleAdminPatch(
  request: Request,
  ctx: AtlasContext,
  id: string,
): Promise<Response> {
  const bodyResult = await readJsonBody(request, ADMIN_PATCH_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return adminJsonError(bodyResult.status, bodyResult.error, bodyResult.message, ctx.corsOrigin);
  }
  const parsed = parseAdminPatch(bodyResult.body);
  if (Object.keys(parsed.fieldErrors).length > 0) {
    return adminJsonError(
      400,
      'invalid_patch',
      'Submission patch is invalid.',
      ctx.corsOrigin,
      parsed.fieldErrors,
    );
  }
  const existing = await loadSubmissionByIdOrSlug(ctx.db, id);
  if (!existing) {
    return adminJsonError(404, 'submission_not_found', 'Submission not found.', ctx.corsOrigin);
  }
  const nowIso = new Date().toISOString();
  const updates: Record<string, unknown> = { ...parsed.updates };
  const nextStatus: SubmissionStatus =
    typeof updates.status === 'string' ? (updates.status as SubmissionStatus) : existing.status;

  // Declining / requesting changes requires a reviewer note (new or already stored).
  if (updates.status === 'declined' || updates.status === 'needs_changes') {
    const effectiveNote =
      'reviewer_note' in updates ? updates.reviewer_note : existing.reviewer_note;
    if (typeof effectiveNote !== 'string' || !effectiveNote.trim()) {
      return adminJsonError(400, 'invalid_patch', 'Submission patch is invalid.', ctx.corsOrigin, {
        reviewer_note: 'A reviewer note is required when declining or requesting changes.',
      });
    }
  }

  // Slug resolution + uniqueness: explicit slug conflicts are rejected; generated slugs get -2, -3, ...
  let explicitSlug: string | null = null;
  if ('slug' in updates) {
    if (typeof updates.slug === 'string' && updates.slug) {
      if (await slugOwnedByOther(ctx.db, updates.slug, [existing.id])) {
        return adminJsonError(409, 'slug_taken', 'Slug is already in use.', ctx.corsOrigin, {
          slug: `Slug "${updates.slug}" is already used by another submission.`,
        });
      }
      explicitSlug = updates.slug;
    } else {
      updates.slug = null;
    }
  }
  if (nextStatus === 'approved' && !explicitSlug) {
    const currentSlug = 'slug' in updates ? updates.slug : existing.slug;
    if (typeof currentSlug === 'string' && currentSlug) {
      if ('slug' in updates) updates.slug = currentSlug;
    } else {
      const titleForSlug = typeof updates.title === 'string' ? updates.title : existing.title;
      updates.slug = await resolveGeneratedApprovalSlug(ctx.db, existing, titleForSlug);
    }
  }

  // Status transition side effects.
  if (typeof updates.status === 'string') {
    const status = updates.status as SubmissionStatus;
    if (status === 'approved') {
      updates.held = 0;
      if (!existing.approved_at || existing.status !== 'approved') updates.approved_at = nowIso;
      if (!existing.reviewed_at || existing.status !== 'approved') updates.reviewed_at = nowIso;
    } else if (status === 'needs_changes' || status === 'declined') {
      updates.held = 0;
      updates.reviewed_at = nowIso;
      updates.approved_at = null;
    } else if (status === 'pending') {
      updates.held = 0;
      updates.approved_at = null;
    } else if (status === 'in_review') {
      if (!('held' in updates)) updates.held = existing.held;
      if (existing.status !== 'in_review') updates.reviewed_at = nowIso;
      updates.approved_at = null;
    }
  }
  if ('reviewer' in updates && updates.reviewer !== null) {
    updates.reviewed_at = updates.reviewed_at ?? nowIso;
  }
  updates.updated_at = nowIso;

  const columns = Object.keys(updates).filter((key) =>
    [
      'status',
      'title',
      'reviewer_note',
      'reviewer',
      'slug',
      'evidence_json',
      'revision_number',
      'revision_history_json',
      'supersedes',
      'held',
      'filter_reason_codes',
      'reviewed_at',
      'approved_at',
      'updated_at',
    ].includes(key),
  );
  if (columns.length === 0) {
    return adminJsonError(400, 'invalid_patch', 'No supported fields to update.', ctx.corsOrigin);
  }
  const setSql = columns.map((column) => `${column} = ?`).join(', ');
  const values = columns.map((column) => updates[column]);
  await dbRun(
    ctx.db,
    `UPDATE submissions SET ${setSql} WHERE id = ?`,
    ...values,
    existing.id,
  );
  await invalidateListCaches(
    ctx.db,
    [CACHE_META_PENDING_KEY, CACHE_META_APPROVED_KEY],
    nowIso,
    ctx.kv,
  );
  const row = await loadSubmissionById(ctx.db, existing.id);
  if (!row) {
    return adminJsonError(500, 'internal_error', 'Submission could not be reloaded.', ctx.corsOrigin);
  }
  const voteEntries = await makeVoteEntriesForRows(ctx.db, [row], nowIso);
  const detail = adminDetailFromRow(
    row,
    voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso),
  );
  return jsonResponse(
    { ok: true, published: row.status === 'approved', submission: detail },
    { corsOrigin: ctx.corsOrigin },
  );
}

async function handleAdminDelete(ctx: AtlasContext, id: string): Promise<Response> {
  const existing = await loadSubmissionByIdOrSlug(ctx.db, id);
  if (!existing) {
    return adminJsonError(404, 'submission_not_found', 'Submission not found.', ctx.corsOrigin);
  }
  const nowIso = new Date().toISOString();
  await dbBatch(ctx.db, [
    ctx.db.prepare('DELETE FROM votes WHERE submission_id = ?').bind(existing.id),
    ctx.db.prepare('DELETE FROM reactions WHERE submission_id = ?').bind(existing.id),
    ctx.db.prepare('DELETE FROM submissions WHERE id = ?').bind(existing.id),
  ]);
  await invalidateListCaches(
    ctx.db,
    [CACHE_META_PENDING_KEY, CACHE_META_APPROVED_KEY],
    nowIso,
    ctx.kv,
  );
  return jsonResponse({ ok: true, deleted: true, id: existing.id }, { corsOrigin: ctx.corsOrigin });
}

async function handleAdminMerge(
  request: Request,
  ctx: AtlasContext,
  pathId: string,
): Promise<Response> {
  const bodyResult = await readJsonBody(request, ADMIN_PATCH_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return adminJsonError(bodyResult.status, bodyResult.error, bodyResult.message, ctx.corsOrigin);
  }
  const body = bodyResult.body;
  const targetRaw = body.targetId ?? body.into ?? body.target;
  const sourceRaw = body.sourceId ?? body.duplicateId ?? body.source;
  let sourceId: string | null = null;
  let targetId: string | null = null;
  if (typeof sourceRaw === 'string' && sourceRaw.trim()) {
    // Form: path id is the target, body names the duplicate source.
    targetId = pathId;
    sourceId = sourceRaw.trim();
  } else if (typeof targetRaw === 'string' && targetRaw.trim()) {
    // Form: path id is the duplicate source, body names the target to keep.
    sourceId = pathId;
    targetId = targetRaw.trim();
  } else {
    return adminJsonError(
      400,
      'invalid_merge',
      'Provide targetId (or into) naming the submission to keep.',
      ctx.corsOrigin,
    );
  }
  if (sourceId === targetId) {
    return adminJsonError(400, 'invalid_merge', 'Cannot merge a submission into itself.', ctx.corsOrigin);
  }
  const source = await loadSubmissionByIdOrSlug(ctx.db, sourceId);
  const target = await loadSubmissionByIdOrSlug(ctx.db, targetId);
  if (!source) {
    return adminJsonError(404, 'submission_not_found', 'Source submission not found.', ctx.corsOrigin);
  }
  if (!target) {
    return adminJsonError(404, 'submission_not_found', 'Target submission not found.', ctx.corsOrigin);
  }
  const nowIso = new Date().toISOString();
  await dbBatch(ctx.db, [
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO votes (submission_id, ballot_id, value, created_at, updated_at)
         SELECT ?, ballot_id, value, created_at, updated_at FROM votes WHERE submission_id = ?`,
      )
      .bind(target.id, source.id),
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO reactions (submission_id, ballot_id, reaction, created_at, updated_at)
         SELECT ?, ballot_id, reaction, created_at, updated_at FROM reactions WHERE submission_id = ?`,
      )
      .bind(target.id, source.id),
    ctx.db.prepare('DELETE FROM votes WHERE submission_id = ?').bind(source.id),
    ctx.db.prepare('DELETE FROM reactions WHERE submission_id = ?').bind(source.id),
    ctx.db.prepare('DELETE FROM submissions WHERE id = ?').bind(source.id),
  ]);
  await invalidateListCaches(
    ctx.db,
    [CACHE_META_PENDING_KEY, CACHE_META_APPROVED_KEY],
    nowIso,
    ctx.kv,
  );
  const row = await loadSubmissionById(ctx.db, target.id);
  if (!row) {
    return adminJsonError(500, 'internal_error', 'Target submission could not be reloaded.', ctx.corsOrigin);
  }
  const voteEntries = await makeVoteEntriesForRows(ctx.db, [row], nowIso);
  const detail = adminDetailFromRow(
    row,
    voteEntries.get(row.id) ?? buildVoteSummaryEntry(row.id, undefined, nowIso),
  );
  return jsonResponse(
    {
      ok: true,
      merged: { sourceId: source.id, targetId: target.id },
      target: detail,
      submission: detail,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

async function handleAdminRebuildCache(ctx: AtlasContext): Promise<Response> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const pending = await readThroughListCache<Record<string, unknown>>(
    ctx,
    'pending',
    nowMs,
    true,
    (iso) => loadPendingItems(ctx, iso),
    parsePublicItem,
    true,
  );
  const approved = await readThroughListCache<Record<string, unknown>>(
    ctx,
    'approved',
    nowMs,
    true,
    (iso) => loadApprovedItems(ctx, iso),
    parsePublicItem,
    true,
  );
  const counts = await adminQueueCounts(ctx.db);
  const kvWrites = (pending.kvWritten ? 1 : 0) + (approved.kvWritten ? 1 : 0);
  return jsonResponse(
    {
      ok: true,
      generatedAt: nowIso,
      rebuilt: ['pending', 'approved'],
      kvWrites,
      kvAvailable: !!ctx.kv,
      ...(ctx.kv ? {} : { warning: 'KV binding not configured; D1 remains the source of truth.' }),
      counts,
      sizes: { pending: pending.items.length, approved: approved.items.length },
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

async function handleAdminStats(ctx: AtlasContext): Promise<Response> {
  const nowIso = new Date().toISOString();
  const counts = await adminQueueCounts(ctx.db);
  const voteCount = await dbFirst<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM votes');
  const reactionCount = await dbFirst<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM reactions');
  const meta = await dbAll<Record<string, unknown>>(
    ctx.db,
    'SELECT key, version, updated_at, last_kv_write_at FROM cache_meta ORDER BY key',
  );
  return jsonResponse(
    {
      ok: true,
      generatedAt: nowIso,
      counts,
      votes: Number(voteCount?.c) || 0,
      reactions: Number(reactionCount?.c) || 0,
      cacheMeta: meta,
      kvAvailable: !!ctx.kv,
    },
    { corsOrigin: ctx.corsOrigin },
  );
}

export async function handleAtlasAdmin(
  request: Request,
  ctx: AtlasContext,
  path: string,
): Promise<Response> {
  const auth = await verifyAdminRequest(request, ctx.env, ctx.db);
  if (!auth.ok) {
    return adminJsonError(
      auth.status,
      auth.error,
      auth.message,
      ctx.corsOrigin,
      undefined,
      auth.retryAfter
        ? { 'Retry-After': String(auth.retryAfter), ...(auth.status === 429 ? { 'Cache-Control': 'no-store' } : {}) }
        : undefined,
    );
  }
  const url = new URL(request.url);

  if (path === '/v1/admin/queue' || path === '/v1/admin/submissions') {
    if (request.method !== 'GET') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Only GET is supported for this endpoint.' },
        { status: 405, corsOrigin: ctx.corsOrigin, extraHeaders: { Allow: 'GET, OPTIONS' } },
      );
    }
    return handleAdminQueue(request, ctx, url);
  }
  if (path === '/v1/admin/stats') {
    if (request.method !== 'GET') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Only GET is supported for this endpoint.' },
        { status: 405, corsOrigin: ctx.corsOrigin, extraHeaders: { Allow: 'GET, OPTIONS' } },
      );
    }
    return handleAdminStats(ctx);
  }
  if (path === '/v1/admin/rebuild-cache' || path === '/v1/admin/cache/rebuild') {
    if (request.method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Only POST is supported for this endpoint.' },
        { status: 405, corsOrigin: ctx.corsOrigin, extraHeaders: { Allow: 'POST, OPTIONS' } },
      );
    }
    return handleAdminRebuildCache(ctx);
  }

  const mergeMatch = /^\/v1\/admin\/submissions\/([^/]+)\/merge$/.exec(path);
  if (mergeMatch) {
    const id = decodeURIComponentSafe(mergeMatch[1]);
    if (!id) {
      return adminJsonError(400, 'invalid_id', 'Submission id is invalid.', ctx.corsOrigin);
    }
    if (request.method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method_not_allowed', message: 'Only POST is supported for this endpoint.' },
        { status: 405, corsOrigin: ctx.corsOrigin, extraHeaders: { Allow: 'POST, OPTIONS' } },
      );
    }
    return handleAdminMerge(request, ctx, id);
  }

  const detailMatch = /^\/v1\/admin\/submissions\/([^/]+)$/.exec(path);
  if (detailMatch) {
    const id = decodeURIComponentSafe(detailMatch[1]);
    if (!id) {
      return adminJsonError(400, 'invalid_id', 'Submission id is invalid.', ctx.corsOrigin);
    }
    if (request.method === 'GET') return handleAdminDetail(ctx, id);
    if (request.method === 'PATCH') return handleAdminPatch(request, ctx, id);
    if (request.method === 'DELETE') return handleAdminDelete(ctx, id);
    return jsonResponse(
      { ok: false, error: 'method_not_allowed', message: 'Use GET, PATCH or DELETE.' },
      { status: 405, corsOrigin: ctx.corsOrigin, extraHeaders: { Allow: 'GET, PATCH, DELETE, OPTIONS' } },
    );
  }

  return adminJsonError(404, 'not_found', 'Unknown admin endpoint.', ctx.corsOrigin);
}

function decodeURIComponentSafe(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded && decoded.length <= 120 ? decoded : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Health / endpoint-index helpers used by index.ts
// ---------------------------------------------------------------------------

export function atlasTurnstileHealth(env: Env): Record<string, unknown> {
  const secret = nonEmptyString(env.TURNSTILE_SECRET);
  const siteKey = nonEmptyString(env.TURNSTILE_SITE_KEY);
  if (!secret && !siteKey) return {};
  const out: Record<string, unknown> = {};
  out.turnstileRequired = !!secret;
  if (siteKey) out.turnstileSiteKey = siteKey;
  return out;
}

export function atlasEndpointIndex(): Record<string, unknown> {
  return {
    atlasSubmissionCreate: 'POST /v1/atlas/submissions',
    atlasSubmissionDetail: '/v1/atlas/submissions/{id}',
    atlasApprovedFeed: '/v1/atlas/submissions?status=approved',
    atlasVote: 'POST /v1/atlas/submissions/{id}/vote',
    atlasReaction: 'POST /v1/atlas/submissions/{id}/reaction',
    atlasVoteSummary: '/v1/atlas/votes?ids={id1},{id2}',
    atlasVoteSummarySingle: '/v1/atlas/submissions/{id}/votes',
    atlasAdmin: '/v1/admin/*',
    atlasAdminRevisionQueue: 'GET /v1/admin/revision-queue',
    atlasAdminRevision: 'GET|PATCH /v1/admin/revisions/{id}',
  };
}

export { boundText, PREVIEW_LIMITS };
