/**
 * Workstream D Phase 2: owned submissions + admin-reviewed edit revisions.
 *
 * - `submissions.owner_user_id` (migration 0003) links logged-in submissions to
 *   `users.id`; guest submissions stay NULL and can never be revised.
 * - Owners propose edit revisions (`submission_revisions`, status pending or
 *   in_review when the content filter holds suspicious text). Pending reviews
 *   never touch the live `submissions` row or public feeds.
 * - Admin approval copies the revision content into the existing submissions
 *   row IN PLACE (same id, slug, votes/reactions and created_at), bumps
 *   revision_number, appends revision history, supersedes any other open
 *   revision and invalidates the public list caches.
 * - All owner queries filter by owner_user_id; another user's submission
 *   behaves exactly like a missing id (404, never 403).
 */
import {
  ADMIN_PATCH_BODY_MAX_BYTES,
  CACHE_META_APPROVED_KEY,
  CACHE_META_PENDING_KEY,
  OPTIONAL_TEXT_KEYS,
  adminDetailFromRow,
  adminSummaryFromRow,
  buildVoteSummaryEntry,
  computeBuildHash,
  consumeRateLimits,
  getClientIp,
  invalidateListCaches,
  loadSubmissionById,
  makeVoteEntriesForRows,
  parseExtras,
  parseRevisionHistory,
  parseJsonValue,
  parseReasonCodes,
  parseTags,
  rateLimitedResponse,
  readJsonBody,
  resolveGeneratedApprovalSlug,
  rowMeta,
  rowPreview,
  validateSubmissionPayload,
  verifyAdminRequest,
  verifyTurnstileToken,
  type AtlasContext,
  type SubmissionRow,
} from './atlas';
import {
  authFailureResponse,
  authenticateRequest,
  type AccountsContext,
} from './accounts';
import {
  collectSubmissionFilterFields,
  filterContent,
  type FilterReasonCode,
} from './filter';
import {
  isRecord,
  jsonResponse,
  type D1DatabaseLike,
  type Env,
  type KVNamespaceLike,
} from './core';

// ---------------------------------------------------------------------------
// Constants + types
// ---------------------------------------------------------------------------

export const REVISION_STATUSES = [
  'pending',
  'in_review',
  'needs_changes',
  'approved',
  'declined',
  'superseded',
] as const;
export type RevisionStatus = (typeof REVISION_STATUSES)[number];

export const REVISION_OPEN_STATUSES = ['pending', 'in_review'] as const;
export const REVISION_DECISION_STATUSES = ['approved', 'needs_changes', 'declined'] as const;
export type RevisionDecisionStatus = (typeof REVISION_DECISION_STATUSES)[number];

/** Revision create body cap: build ≤128 KiB + extras/evidence/meta ≤176 KiB. */
export const REVISION_BODY_MAX_BYTES = 176 * 1024;
export const REVISION_EVIDENCE_MAX_BYTES = 8192;
export const REVISION_EXTRAS_MAX_BYTES = 16384;
export const REVISION_NOTE_MAX_LENGTH = 1000;
export const REVISION_REVIEWER_MAX_LENGTH = 80;
/** Retained revision rows per submission; older resolved rows are summarized. */
export const MAX_RETAINED_REVISIONS = 20;
export const MAX_REVISION_HISTORY_ENTRIES = 20;
/** Per-IP and per-user revision rate limits (Turnstile still guards every write). */
export const REVISION_RATE_LIMITS = {
  ip10m: { limit: 30, windowSeconds: 600 },
  ipDay: { limit: 120, windowSeconds: 86400 },
  user10m: { limit: 30, windowSeconds: 600 },
  userDay: { limit: 120, windowSeconds: 86400 },
} as const;

export interface SubmissionRevisionRow {
  id: string;
  submission_id: string;
  revision_number: number;
  build_json: string;
  title: string;
  credit: string;
  era: string;
  summary: string;
  strategy: string;
  extras_json: string;
  tags_json: string;
  evidence_json: string | null;
  meta_json: string;
  build_hash: string;
  status: RevisionStatus;
  held: number;
  filter_reason_codes: string;
  reviewer_note: string | null;
  reviewer: string | null;
  reviewed_at: string | null;
  approved_at: string | null;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
}

interface RevisionContext {
  env: Env;
  db: D1DatabaseLike;
  corsOrigin: string | null;
  kv?: KVNamespaceLike;
}

const EXTRA_KEYS_ALLOWED = new Set<string>([
  ...OPTIONAL_TEXT_KEYS,
  'contentWarnings',
  'realmDepth',
  'rd',
  'experimental',
  'plannerUrl',
  'sourceUrl',
  'specName',
]);

const UNSUPPORTED_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const encoder = new TextEncoder();
function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

function charLen(value: string): number {
  return [...value].length;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function rateSecret(env: Env): string {
  return nonEmptyString(env.ADMIN_TOKEN) ?? 'iru-api-rate-limit';
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateRevisionId(): string {
  return `rev_${randomHex(10)}`;
}

function decodeIdSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded && decoded.length <= 120 ? decoded : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function revisionJson(
  ctx: RevisionContext,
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

function revisionError(
  ctx: RevisionContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return revisionJson(ctx, { ok: false, error, message, ...extra }, status);
}

function adminError(
  ctx: RevisionContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    { ok: false, error, message, ...extra },
    {
      status,
      corsOrigin: ctx.corsOrigin,
      cacheControl: 'no-store',
      extraHeaders: {
        ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        ...(extraHeaders ?? {}),
      },
    },
  );
}

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------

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

async function loadOwnedSubmission(
  db: D1DatabaseLike,
  userId: string,
  id: string,
): Promise<SubmissionRow | null> {
  return await dbFirst<SubmissionRow>(
    db,
    'SELECT * FROM submissions WHERE id = ? AND owner_user_id = ?',
    id,
    userId,
  );
}

async function loadRevisionById(
  db: D1DatabaseLike,
  id: string,
): Promise<SubmissionRevisionRow | null> {
  return await dbFirst<SubmissionRevisionRow>(
    db,
    'SELECT * FROM submission_revisions WHERE id = ?',
    id,
  );
}

async function getOpenRevision(
  db: D1DatabaseLike,
  submissionId: string,
): Promise<SubmissionRevisionRow | null> {
  return await dbFirst<SubmissionRevisionRow>(
    db,
    `SELECT * FROM submission_revisions
     WHERE submission_id = ? AND status IN ('pending', 'in_review')
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    submissionId,
  );
}

async function loadRevisionsForSubmission(
  db: D1DatabaseLike,
  submissionId: string,
): Promise<SubmissionRevisionRow[]> {
  return await dbAll<SubmissionRevisionRow>(
    db,
    `SELECT * FROM submission_revisions WHERE submission_id = ?
     ORDER BY revision_number DESC, created_at DESC, id DESC`,
    submissionId,
  );
}

async function loadRevisionsForSubmissions(
  db: D1DatabaseLike,
  submissionIds: readonly string[],
): Promise<Map<string, SubmissionRevisionRow[]>> {
  const map = new Map<string, SubmissionRevisionRow[]>();
  for (const id of submissionIds) map.set(id, []);
  const unique = [...new Set(submissionIds.filter((id) => id.length > 0))];
  const CHUNK = 80;
  for (let start = 0; start < unique.length; start += CHUNK) {
    const chunk = unique.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await dbAll<SubmissionRevisionRow>(
      db,
      `SELECT * FROM submission_revisions WHERE submission_id IN (${placeholders})
       ORDER BY submission_id ASC, revision_number DESC, created_at DESC, id DESC`,
      ...chunk,
    );
    for (const row of rows) {
      map.get(row.submission_id)?.push(row);
    }
  }
  return map;
}

function isOpenRevisionStatus(status: string): boolean {
  return status === 'pending' || status === 'in_review';
}

// ---------------------------------------------------------------------------
// Serializers (owner + admin)
// ---------------------------------------------------------------------------

function revisionMeta(row: SubmissionRevisionRow, liveSupersedes: string | null): Record<string, unknown> {
  return rowMeta({
    title: row.title,
    credit: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    extras_json: row.extras_json,
    tags_json: row.tags_json,
    supersedes: liveSupersedes,
  });
}

function ownerRevisionSummary(row: SubmissionRevisionRow): Record<string, unknown> {
  return {
    id: row.id,
    submissionId: row.submission_id,
    revisionNumber: Number(row.revision_number),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewerNote: row.reviewer_note,
    reviewer: row.reviewer,
    reviewedAt: row.reviewed_at,
    approvedAt: row.approved_at,
  };
}

export function ownerRevisionFromRow(
  row: SubmissionRevisionRow,
  liveSupersedes: string | null = null,
): Record<string, unknown> {
  const extras = parseExtras(row);
  return {
    ...ownerRevisionSummary(row),
    title: row.title,
    credit: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    tags: parseTags(row),
    extras,
    meta: revisionMeta(row, liveSupersedes),
    build: parseJsonValue<unknown>(row.build_json, null),
    evidence: parseJsonValue<unknown>(row.evidence_json, null),
  };
}

function ownerOpenRevisionSummary(row: SubmissionRevisionRow): Record<string, unknown> {
  return {
    id: row.id,
    status: row.status,
    revisionNumber: Number(row.revision_number),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewerNote: row.reviewer_note,
  };
}

export function ownerSubmissionFromRow(
  row: SubmissionRow,
  revisions: readonly SubmissionRevisionRow[],
): Record<string, unknown> {
  const open = revisions.find((rev) => isOpenRevisionStatus(rev.status)) ?? null;
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    slug: row.slug,
    credit: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    tags: parseTags(row),
    extras: parseExtras(row),
    meta: rowMeta(row),
    build: parseJsonValue<unknown>(row.build_json, null),
    evidence: parseJsonValue<unknown>(row.evidence_json, null),
    reviewerNote: row.reviewer_note,
    reviewer: row.reviewer,
    reviewedAt: row.reviewed_at,
    approvedAt: row.approved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revisionNumber: Number(row.revision_number) || 1,
    revisionHistory: parseRevisionHistory(row),
    ...(row.supersedes ? { supersedes: row.supersedes } : {}),
    openRevision: open ? ownerOpenRevisionSummary(open) : null,
  };
}

function adminRevisionSummary(
  row: SubmissionRevisionRow,
  liveSupersedes: string | null,
): Record<string, unknown> {
  return {
    id: row.id,
    submissionId: row.submission_id,
    revisionNumber: Number(row.revision_number),
    status: row.status,
    held: row.held === 1,
    filterReasonCodes: parseReasonCodes(row),
    buildHash: row.build_hash,
    title: row.title,
    credit: row.credit,
    era: row.era,
    summary: row.summary,
    strategy: row.strategy,
    tags: parseTags(row),
    extras: parseExtras(row),
    meta: revisionMeta(row, liveSupersedes),
    preview: rowPreview(row),
    reviewerNote: row.reviewer_note,
    reviewer: row.reviewer,
    reviewedAt: row.reviewed_at,
    approvedAt: row.approved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdByUserId: row.created_by_user_id,
  };
}

function adminRevisionDetail(
  row: SubmissionRevisionRow,
  liveSupersedes: string | null,
): Record<string, unknown> {
  return {
    ...adminRevisionSummary(row, liveSupersedes),
    build: parseJsonValue<unknown>(row.build_json, null),
    evidence: parseJsonValue<unknown>(row.evidence_json, null),
  };
}

// ---------------------------------------------------------------------------
// Owner list pagination
// ---------------------------------------------------------------------------

function parseLimitOffset(
  url: URL,
): { ok: true; limit: number; offset: number } | { ok: false; error: string; message: string } {
  let limit = 50;
  const limitRaw = url.searchParams.get('limit');
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw.trim())) {
      return { ok: false, error: 'invalid_limit', message: 'limit must be a positive integer.' };
    }
    limit = Math.min(200, Math.max(1, Number(limitRaw.trim())));
  }
  let offset = 0;
  const offsetRaw = url.searchParams.get('offset');
  if (offsetRaw !== null) {
    if (!/^\d+$/.test(offsetRaw.trim())) {
      return { ok: false, error: 'invalid_offset', message: 'offset must be a non-negative integer.' };
    }
    offset = Math.min(100000, Number(offsetRaw.trim()));
  }
  return { ok: true, limit, offset };
}

// ---------------------------------------------------------------------------
// GET /v1/me/submissions
// ---------------------------------------------------------------------------

export async function handleOwnSubmissionList(
  request: Request,
  ctx: AccountsContext,
  url: URL,
): Promise<Response> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return authFailureResponse(auth, ctx.corsOrigin);
  const userId = auth.session.user.id;

  const paging = parseLimitOffset(url);
  if (!paging.ok) return revisionError(ctx, 400, paging.error, paging.message);

  const rows = await dbAll<SubmissionRow>(
    ctx.db,
    `SELECT * FROM submissions WHERE owner_user_id = ?
     ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
    userId,
    paging.limit + 1,
    paging.offset,
  );
  const hasMore = rows.length > paging.limit;
  const page = rows.slice(0, paging.limit);
  const revisionsBySubmission = await loadRevisionsForSubmissions(
    ctx.db,
    page.map((row) => row.id),
  );

  const submissions = page.map((row) => {
    const revisions = revisionsBySubmission.get(row.id) ?? [];
    const open = revisions.find((rev) => isOpenRevisionStatus(rev.status)) ?? null;
    const latest = revisions[0] ?? null;
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      slug: row.slug,
      reviewerNote: row.reviewer_note,
      approvedAt: row.approved_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revisionNumber: Number(row.revision_number) || 1,
      openRevision: open ? ownerOpenRevisionSummary(open) : null,
      latestRevision: latest
        ? {
            id: latest.id,
            status: latest.status,
            revisionNumber: Number(latest.revision_number),
            title: latest.title,
            createdAt: latest.created_at,
            updatedAt: latest.updated_at,
            reviewerNote: latest.reviewer_note,
            reviewedAt: latest.reviewed_at,
            approvedAt: latest.approved_at,
          }
        : null,
    };
  });

  return revisionJson(ctx, {
    ok: true,
    submissions,
    count: submissions.length,
    hasMore,
    limit: paging.limit,
    offset: paging.offset,
  });
}

// ---------------------------------------------------------------------------
// GET /v1/me/submissions/:id
// ---------------------------------------------------------------------------

export async function handleOwnSubmissionDetail(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return authFailureResponse(auth, ctx.corsOrigin);
  const row = await loadOwnedSubmission(ctx.db, auth.session.user.id, id);
  if (!row) return revisionError(ctx, 404, 'submission_not_found', 'Submission not found.');
  const revisions = await loadRevisionsForSubmission(ctx.db, row.id);
  return revisionJson(ctx, {
    ok: true,
    submission: ownerSubmissionFromRow(row, revisions),
    revisions: revisions.map((rev) => ownerRevisionFromRow(rev, row.supersedes)),
  });
}

// ---------------------------------------------------------------------------
// POST /v1/me/submissions/:id/revisions
// ---------------------------------------------------------------------------

interface PreparedRevisionInput {
  build: Record<string, unknown>;
  meta: {
    title: string;
    credit: string;
    era: string;
    summary: string;
    strategy: string;
    tags: string[];
    extras: Record<string, unknown>;
  };
  evidenceJson: string | null;
  turnstileToken: string;
}

type PrepareRevisionResult =
  | { ok: true; value: PreparedRevisionInput }
  | { ok: false; fieldErrors: Record<string, string> };

function prepareRevisionInput(
  body: Record<string, unknown>,
  live: SubmissionRow,
): PrepareRevisionResult {
  const fieldErrors: Record<string, string> = {};
  const liveExtras = parseExtras(live);
  const metaSource: Record<string, unknown> = {};
  for (const key of Object.keys(liveExtras)) {
    if (EXTRA_KEYS_ALLOWED.has(key)) metaSource[key] = liveExtras[key];
  }
  metaSource.title = body.title !== undefined ? body.title : live.title;
  metaSource.credit = body.credit !== undefined ? body.credit : live.credit;
  metaSource.era = body.era !== undefined ? body.era : live.era;
  metaSource.summary = body.summary !== undefined ? body.summary : live.summary;
  metaSource.strategy = body.strategy !== undefined ? body.strategy : live.strategy;
  metaSource.tags = body.tags !== undefined ? body.tags : parseTags(live);

  if (body.extras !== undefined) {
    if (!isRecord(body.extras)) {
      fieldErrors.extras = 'Must be a JSON object.';
    } else {
      for (const [key, value] of Object.entries(body.extras)) {
        if (!EXTRA_KEYS_ALLOWED.has(key)) {
          fieldErrors[`extras.${key}`] = 'Unknown field.';
          continue;
        }
        // Keep the two realm-depth aliases mutually exclusive when overriding.
        if (key === 'rd' || key === 'realmDepth') {
          delete metaSource.rd;
          delete metaSource.realmDepth;
        }
        if (value === null || value === undefined) {
          delete metaSource[key];
        } else {
          metaSource[key] = value;
        }
      }
    }
  }

  const validatorBody: Record<string, unknown> = {
    build: body.build,
    meta: metaSource,
  };
  for (const tokenKey of ['turnstileToken', 'turnstile_token', 'cf-turnstile-response'] as const) {
    if (body[tokenKey] !== undefined) validatorBody[tokenKey] = body[tokenKey];
  }
  const validation = validateSubmissionPayload(validatorBody);
  if (!validation.ok) {
    for (const [key, message] of Object.entries(validation.fieldErrors)) {
      if (!(key in fieldErrors)) fieldErrors[key] = message;
    }
  }

  // Evidence is optional on revisions; omitted preserves the live evidence.
  let evidenceJson: string | null = live.evidence_json ?? null;
  if (body.evidence !== undefined) {
    if (body.evidence === null) {
      evidenceJson = null;
    } else if (!isRecord(body.evidence)) {
      fieldErrors.evidence = 'Must be a JSON object or null.';
    } else {
      let size = Infinity;
      try {
        size = utf8Length(JSON.stringify(body.evidence));
      } catch {
        size = Infinity;
      }
      if (size > REVISION_EVIDENCE_MAX_BYTES) {
        fieldErrors.evidence = `Is too large (max ${REVISION_EVIDENCE_MAX_BYTES} bytes).`;
      } else {
        evidenceJson = JSON.stringify(body.evidence);
      }
    }
  }

  if (validation.ok && !('extras' in fieldErrors)) {
    let extrasSize = Infinity;
    try {
      extrasSize = utf8Length(JSON.stringify(validation.value.meta.extras));
    } catch {
      extrasSize = Infinity;
    }
    if (extrasSize > REVISION_EXTRAS_MAX_BYTES) {
      fieldErrors.extras = `Is too large (max ${REVISION_EXTRAS_MAX_BYTES} bytes).`;
    }
  }

  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  if (!validation.ok) return { ok: false, fieldErrors };
  const v = validation.value;
  return {
    ok: true,
    value: {
      build: v.build,
      meta: {
        title: v.meta.title,
        credit: v.meta.credit,
        era: v.meta.era,
        summary: v.meta.summary,
        strategy: v.meta.strategy,
        tags: v.meta.tags,
        extras: v.meta.extras,
      },
      evidenceJson,
      turnstileToken: v.turnstileToken,
    },
  };
}

export async function handleRevisionCreate(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return authFailureResponse(auth, ctx.corsOrigin);
  const userId = auth.session.user.id;

  const live = await loadOwnedSubmission(ctx.db, userId, id);
  if (!live) return revisionError(ctx, 404, 'submission_not_found', 'Submission not found.');

  const turnstileSecret = nonEmptyString(ctx.env.TURNSTILE_SECRET);
  if (!turnstileSecret) {
    return revisionError(
      ctx,
      503,
      'turnstile_unavailable',
      'Revision verification is temporarily unavailable.',
    );
  }

  const nowMs = Date.now();
  const ip = getClientIp(request);
  const limited = await consumeRateLimits(
    ctx.db,
    rateSecret(ctx.env),
    [
      {
        bucket: 'revision-ip-10m',
        limit: REVISION_RATE_LIMITS.ip10m.limit,
        windowSeconds: REVISION_RATE_LIMITS.ip10m.windowSeconds,
        subject: ip,
      },
      {
        bucket: 'revision-ip-1d',
        limit: REVISION_RATE_LIMITS.ipDay.limit,
        windowSeconds: REVISION_RATE_LIMITS.ipDay.windowSeconds,
        subject: ip,
      },
      {
        bucket: 'revision-user-10m',
        limit: REVISION_RATE_LIMITS.user10m.limit,
        windowSeconds: REVISION_RATE_LIMITS.user10m.windowSeconds,
        subject: userId,
      },
      {
        bucket: 'revision-user-1d',
        limit: REVISION_RATE_LIMITS.userDay.limit,
        windowSeconds: REVISION_RATE_LIMITS.userDay.windowSeconds,
        subject: userId,
      },
    ],
    nowMs,
  );
  if (!limited.ok) return rateLimitedResponse(limited.retryAfter, ctx.corsOrigin);

  const parsedBody = await readJsonBody(request, REVISION_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return revisionError(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const prepared = prepareRevisionInput(parsedBody.body, live);
  if (!prepared.ok) {
    return revisionJson(
      ctx,
      {
        ok: false,
        error: 'invalid_revision',
        message: 'Revision payload is invalid.',
        fieldErrors: prepared.fieldErrors,
      },
      400,
    );
  }
  const input = prepared.value;

  const openExisting = await getOpenRevision(ctx.db, live.id);
  if (openExisting) {
    return revisionError(
      ctx,
      409,
      'open_revision_exists',
      'This submission already has an open revision awaiting review.',
      { openRevision: ownerOpenRevisionSummary(openExisting) },
    );
  }

  const turnstile = await verifyTurnstileToken(turnstileSecret, input.turnstileToken, ip);
  if (!turnstile.ok) {
    return revisionError(ctx, 403, 'turnstile_failed', 'Human verification failed. Please try again.');
  }

  // Deterministic content filter over every free-text field (same rules as new submissions).
  const filterFields = collectSubmissionFilterFields(
    {
      title: input.meta.title,
      credit: input.meta.credit,
      era: input.meta.era,
      summary: input.meta.summary,
      strategy: input.meta.strategy,
      ...input.meta.extras,
      tags: input.meta.tags,
    },
    input.build,
  );
  const filterResult = filterContent(filterFields);
  if (filterResult.reject) {
    return revisionError(
      ctx,
      422,
      'content_rejected',
      'Revision could not be accepted because it did not pass content checks.',
      { reasonCode: 'content_policy' },
    );
  }
  const held = filterResult.held;
  const status: RevisionStatus = held ? 'in_review' : 'pending';
  const reasonCodes: FilterReasonCode[] = filterResult.reasonCodes;

  const nowIso = new Date(nowMs).toISOString();
  const buildHash = await computeBuildHash(input.build);
  const maxRow = await dbFirst<{ max_rev: number | null }>(
    ctx.db,
    'SELECT MAX(revision_number) AS max_rev FROM submission_revisions WHERE submission_id = ?',
    live.id,
  );
  const nextRevisionNumber =
    Math.max(Number(live.revision_number) || 1, Number(maxRow?.max_rev) || 0) + 1;

  const extrasJson = JSON.stringify(input.meta.extras);
  const tagsJson = JSON.stringify(input.meta.tags);
  const buildJson = JSON.stringify(input.build);
  const metaJson = JSON.stringify(
    rowMeta({
      title: input.meta.title,
      credit: input.meta.credit,
      era: input.meta.era,
      summary: input.meta.summary,
      strategy: input.meta.strategy,
      extras_json: extrasJson,
      tags_json: tagsJson,
      supersedes: live.supersedes,
    }),
  );
  const revisionId = generateRevisionId();
  try {
    await dbRun(
      ctx.db,
      `INSERT INTO submission_revisions (
         id, submission_id, revision_number, build_json, title, credit, era, summary, strategy,
         extras_json, tags_json, evidence_json, meta_json, build_hash, status, held,
         filter_reason_codes, reviewer_note, reviewer, reviewed_at, approved_at,
         created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      revisionId,
      live.id,
      nextRevisionNumber,
      buildJson,
      input.meta.title,
      input.meta.credit,
      input.meta.era,
      input.meta.summary,
      input.meta.strategy,
      extrasJson,
      tagsJson,
      input.evidenceJson,
      metaJson,
      buildHash,
      status,
      held ? 1 : 0,
      JSON.stringify(reasonCodes),
      userId,
      nowIso,
      nowIso,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique|constraint/i.test(message)) {
      const openAgain = await getOpenRevision(ctx.db, live.id);
      if (openAgain) {
        return revisionError(
          ctx,
          409,
          'open_revision_exists',
          'This submission already has an open revision awaiting review.',
          { openRevision: ownerOpenRevisionSummary(openAgain) },
        );
      }
      return revisionError(
        ctx,
        409,
        'revision_conflict',
        'A concurrent revision was created. Please reload and try again.',
      );
    }
    throw error;
  }

  const row = await loadRevisionById(ctx.db, revisionId);
  if (!row) {
    return revisionError(ctx, 500, 'internal_error', 'Revision could not be loaded.');
  }
  return revisionJson(ctx, { ok: true, revision: ownerRevisionFromRow(row, live.supersedes) }, 201);
}

// ---------------------------------------------------------------------------
// Admin revision queue / detail / decision
// ---------------------------------------------------------------------------

async function adminRevisionCounts(db: D1DatabaseLike): Promise<Record<string, number>> {
  const counts: Record<string, number> = {
    pending: 0,
    in_review: 0,
    review: 0,
    approved: 0,
    needs_changes: 0,
    declined: 0,
    superseded: 0,
    held: 0,
    all: 0,
  };
  const rows = await dbAll<{ status: string; c: number }>(
    db,
    'SELECT status, COUNT(*) AS c FROM submission_revisions GROUP BY status',
  );
  for (const row of rows) {
    const count = Number(row.c) || 0;
    if (row.status in counts) counts[row.status] = count;
    counts.all += count;
  }
  counts.review = counts.pending + counts.in_review;
  const heldRow = await dbFirst<{ c: number }>(
    db,
    `SELECT COUNT(*) AS c FROM submission_revisions
     WHERE status IN ('pending', 'in_review') AND held = 1`,
  );
  counts.held = Number(heldRow?.c) || 0;
  return counts;
}

export async function handleAdminRevisionQueue(
  ctx: RevisionContext,
  url: URL,
): Promise<Response> {
  const paging = parseLimitOffset(url);
  if (!paging.ok) return adminError(ctx, 400, paging.error, paging.message);

  const nowIso = new Date().toISOString();
  const rows = await dbAll<SubmissionRevisionRow>(
    ctx.db,
    `SELECT * FROM submission_revisions WHERE status IN ('pending', 'in_review')
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    paging.limit,
    paging.offset,
  );

  const liveIds = [...new Set(rows.map((row) => row.submission_id))];
  const liveById = new Map<string, SubmissionRow>();
  const CHUNK = 80;
  for (let start = 0; start < liveIds.length; start += CHUNK) {
    const chunk = liveIds.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const liveRows = await dbAll<SubmissionRow>(
      ctx.db,
      `SELECT * FROM submissions WHERE id IN (${placeholders})`,
      ...chunk,
    );
    for (const row of liveRows) liveById.set(row.id, row);
  }
  const liveRows = [...liveById.values()];
  const voteEntries = await makeVoteEntriesForRows(ctx.db, liveRows, nowIso);

  const revisions = rows.map((rev) => {
    const live = liveById.get(rev.submission_id) ?? null;
    return {
      ...adminRevisionSummary(rev, live?.supersedes ?? null),
      submission: live
        ? adminSummaryFromRow(
            live,
            voteEntries.get(live.id) ?? buildVoteSummaryEntry(live.id, undefined, nowIso),
          )
        : null,
    };
  });
  const counts = await adminRevisionCounts(ctx.db);
  return revisionJson(ctx, {
    ok: true,
    generatedAt: nowIso,
    counts,
    revisions,
    count: revisions.length,
    limit: paging.limit,
    offset: paging.offset,
  });
}

export async function handleAdminRevisionDetail(
  ctx: RevisionContext,
  id: string,
): Promise<Response> {
  const nowIso = new Date().toISOString();
  const rev = await loadRevisionById(ctx.db, id);
  if (!rev) return adminError(ctx, 404, 'revision_not_found', 'Revision not found.');
  const live = await loadSubmissionById(ctx.db, rev.submission_id);
  if (!live) return adminError(ctx, 404, 'submission_not_found', 'Submission not found.');
  const voteEntries = await makeVoteEntriesForRows(ctx.db, [live], nowIso);
  const liveDetail = adminDetailFromRow(
    live,
    voteEntries.get(live.id) ?? buildVoteSummaryEntry(live.id, undefined, nowIso),
  );
  const allRevisions = await loadRevisionsForSubmission(ctx.db, live.id);
  return revisionJson(ctx, {
    ok: true,
    generatedAt: nowIso,
    revision: adminRevisionDetail(rev, live.supersedes),
    submission: liveDetail,
    revisionHistory: parseRevisionHistory(live),
    revisions: allRevisions.map((row) => adminRevisionSummary(row, live.supersedes)),
  });
}

interface ParsedRevisionDecision {
  status: RevisionDecisionStatus | null;
  noteProvided: boolean;
  note: string | null;
  reviewerProvided: boolean;
  reviewer: string | null;
  fieldErrors: Record<string, string>;
}

function parseRevisionDecision(body: Record<string, unknown>): ParsedRevisionDecision {
  const fieldErrors: Record<string, string> = {};
  const allowed = new Set(['status', 'note', 'reviewer_note', 'reviewerNote', 'reviewer']);
  const keys = Object.keys(body);
  if (keys.length === 0) {
    return {
      status: null,
      noteProvided: false,
      note: null,
      reviewerProvided: false,
      reviewer: null,
      fieldErrors: { _: 'At least one field is required.' },
    };
  }
  for (const key of keys) {
    if (!allowed.has(key)) fieldErrors[key] = 'Unknown field.';
  }

  let status: RevisionDecisionStatus | null = null;
  if (typeof body.status === 'string') {
    const normalized = body.status.trim().toLowerCase().replace(/-/g, '_');
    if ((REVISION_DECISION_STATUSES as readonly string[]).includes(normalized)) {
      status = normalized as RevisionDecisionStatus;
    }
  }
  if (!status) {
    fieldErrors.status = `Must be one of: ${REVISION_DECISION_STATUSES.join(', ')}.`;
  }

  const noteProvided = 'note' in body || 'reviewer_note' in body || 'reviewerNote' in body;
  let note: string | null = null;
  if (noteProvided) {
    const raw = 'note' in body ? body.note : 'reviewer_note' in body ? body.reviewer_note : body.reviewerNote;
    if (raw === null) {
      note = null;
    } else if (typeof raw !== 'string') {
      fieldErrors.note = 'Must be a string or null.';
    } else {
      const trimmed = raw.trim();
      if (charLen(trimmed) > REVISION_NOTE_MAX_LENGTH) {
        fieldErrors.note = `Must be at most ${REVISION_NOTE_MAX_LENGTH} characters.`;
      } else if (UNSUPPORTED_CONTROL_RE.test(trimmed)) {
        fieldErrors.note = 'Contains unsupported control characters.';
      } else {
        note = trimmed || null;
      }
    }
  }

  const reviewerProvided = 'reviewer' in body;
  let reviewer: string | null = null;
  if (reviewerProvided) {
    const raw = body.reviewer;
    if (raw === null) {
      reviewer = null;
    } else if (
      typeof raw !== 'string' ||
      !raw.trim() ||
      charLen(raw.trim()) > REVISION_REVIEWER_MAX_LENGTH ||
      /[\r\n]/.test(raw.trim()) ||
      UNSUPPORTED_CONTROL_RE.test(raw.trim())
    ) {
      fieldErrors.reviewer = `Must be a single-line string of at most ${REVISION_REVIEWER_MAX_LENGTH} characters or null.`;
    } else {
      reviewer = raw.trim();
    }
  }

  return { status, noteProvided, note, reviewerProvided, reviewer, fieldErrors };
}

function storedRevisionMetaSource(rev: SubmissionRevisionRow): Record<string, unknown> {
  const extras = parseExtras(rev);
  return {
    ...extras,
    title: rev.title,
    credit: rev.credit,
    era: rev.era,
    summary: rev.summary,
    strategy: rev.strategy,
    tags: parseTags(rev),
  };
}

export async function handleAdminRevisionPatch(
  request: Request,
  ctx: RevisionContext,
  id: string,
): Promise<Response> {
  const bodyResult = await readJsonBody(request, ADMIN_PATCH_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return adminError(ctx, bodyResult.status, bodyResult.error, bodyResult.message);
  }
  const parsed = parseRevisionDecision(bodyResult.body);
  if (Object.keys(parsed.fieldErrors).length > 0 || !parsed.status) {
    return adminError(ctx, 400, 'invalid_patch', 'Revision patch is invalid.', {
      fieldErrors: parsed.fieldErrors,
    });
  }
  const decision = parsed.status;

  const rev = await loadRevisionById(ctx.db, id);
  if (!rev) return adminError(ctx, 404, 'revision_not_found', 'Revision not found.');
  if (!isOpenRevisionStatus(rev.status)) {
    return adminError(ctx, 409, 'revision_not_open', 'Revision is no longer open for review.', {
      status: rev.status,
    });
  }
  const live = await loadSubmissionById(ctx.db, rev.submission_id);
  if (!live) return adminError(ctx, 404, 'submission_not_found', 'Submission not found.');

  const nowIso = new Date().toISOString();
  const effectiveReviewer = parsed.reviewerProvided ? parsed.reviewer : rev.reviewer;

  if (decision !== 'approved') {
    const effectiveNote = parsed.noteProvided ? parsed.note : rev.reviewer_note;
    const result = await ctx.db
      .prepare(
        `UPDATE submission_revisions
         SET status = ?, reviewer_note = ?, reviewer = ?, reviewed_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'in_review')`,
      )
      .bind(decision, effectiveNote, effectiveReviewer, nowIso, nowIso, rev.id)
      .run();
    if (Number(result.meta?.changes ?? 0) !== 1) {
      const current = await loadRevisionById(ctx.db, rev.id);
      return adminError(ctx, 409, 'revision_not_open', 'Revision is no longer open for review.', {
        ...(current ? { status: current.status } : {}),
      });
    }
    const updated = await loadRevisionById(ctx.db, rev.id);
    if (!updated) return adminError(ctx, 500, 'internal_error', 'Revision could not be reloaded.');
    // Live submission row, public feeds and caches stay untouched.
    return revisionJson(ctx, {
      ok: true,
      published: false,
      revision: adminRevisionDetail(updated, live.supersedes),
    });
  }

  // Approval: re-run structural validation + duplicate build_hash check.
  const storedBuild = parseJsonValue<unknown>(rev.build_json, null);
  const validation = validateSubmissionPayload({
    build: storedBuild,
    meta: storedRevisionMetaSource(rev),
  });
  if (!validation.ok) {
    return adminError(ctx, 422, 'invalid_revision', 'Stored revision failed validation.', {
      fieldErrors: validation.fieldErrors,
    });
  }
  const validated = validation.value;
  const buildHash = await computeBuildHash(validated.build);
  const duplicate = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM submissions WHERE build_hash = ? AND id != ?',
    buildHash,
    live.id,
  );
  if (duplicate) {
    return adminError(
      ctx,
      409,
      'duplicate_build_hash',
      'Another submission already uses this build.',
    );
  }

  // Keep the existing slug/URL for in-place edits; generate a normal slug when a
  // never-approved submission is published for the first time via its revision.
  const existingSlug = typeof live.slug === 'string' && live.slug ? live.slug : null;
  const slug =
    existingSlug ??
    (await resolveGeneratedApprovalSlug(ctx.db, live, validated.meta.title, validated.meta.extras));

  const effectiveNote = parsed.noteProvided
    ? parsed.note
    : live.status === 'approved'
      ? live.reviewer_note
      : null;

  const buildJsonToStore = JSON.stringify(validated.build);
  const extrasJsonToStore = JSON.stringify(validated.meta.extras);
  const tagsJsonToStore = JSON.stringify(validated.meta.tags);
  const metaJsonToStore = JSON.stringify(
    rowMeta({
      title: validated.meta.title,
      credit: validated.meta.credit,
      era: validated.meta.era,
      summary: validated.meta.summary,
      strategy: validated.meta.strategy,
      extras_json: extrasJsonToStore,
      tags_json: tagsJsonToStore,
      supersedes: live.supersedes,
    }),
  );
  const revisionNumber = Number(rev.revision_number) || 1;

  // Build next revision_history_json: summarize the replaced live revision plus
  // any older revision rows pruned past the retention cap.
  const allRevisions = await loadRevisionsForSubmission(ctx.db, live.id);
  let history = parseRevisionHistory(live);
  history.push({
    revision: Number(live.revision_number) || 1,
    submissionId: live.id,
    title: live.title.slice(0, 120),
    buildHash: live.build_hash,
    ...(live.approved_at ? { approvedAt: live.approved_at } : {}),
    ...(live.supersedes ? { supersedes: live.supersedes } : {}),
    replacedAt: nowIso,
    source: 'owner_edit',
  });
  const sortedDesc = [...allRevisions].sort(
    (a, b) =>
      Number(b.revision_number) - Number(a.revision_number) ||
      b.created_at.localeCompare(a.created_at) ||
      b.id.localeCompare(a.id),
  );
  const keepIds = new Set(sortedDesc.slice(0, MAX_RETAINED_REVISIONS).map((row) => row.id));
  if (!keepIds.has(rev.id)) {
    keepIds.add(rev.id);
    const lowest = sortedDesc
      .slice(0, MAX_RETAINED_REVISIONS)
      .filter((row) => row.id !== rev.id)
      .pop();
    if (lowest && keepIds.size > MAX_RETAINED_REVISIONS) keepIds.delete(lowest.id);
  }
  const pruneRows = allRevisions.filter((row) => !keepIds.has(row.id));
  for (const row of pruneRows) {
    history.push({
      revision: Number(row.revision_number) || 0,
      submissionId: row.submission_id,
      title: row.title.slice(0, 120),
      buildHash: row.build_hash,
      status: row.status,
      createdAt: row.created_at,
      ...(row.approved_at ? { approvedAt: row.approved_at } : {}),
      ...(row.reviewed_at ? { reviewedAt: row.reviewed_at } : {}),
      archivedAt: nowIso,
      source: 'owner_edit',
    });
  }
  if (history.length > MAX_REVISION_HISTORY_ENTRIES) {
    history = history.slice(-MAX_REVISION_HISTORY_ENTRIES);
  }
  const historyJson = JSON.stringify(history);

  // Statement 1 copies the revision onto the live row only while the revision
  // is still open (concurrent approvals: exactly one wins). Statements 2-4 are
  // guarded by the submission stamp written by statement 1 so a losing batch is
  // a no-op even outside a transactional D1 runtime.
  const batchStatements = [
    ctx.db
      .prepare(
        `UPDATE submissions SET
           build_json = ?, build_hash = ?, title = ?, credit = ?, era = ?, summary = ?,
           strategy = ?, extras_json = ?, tags_json = ?, evidence_json = ?, meta_json = ?,
           status = 'approved', held = 0, filter_reason_codes = '[]',
           reviewer = ?, reviewer_note = ?, reviewed_at = ?, approved_at = ?,
           revision_number = ?, revision_history_json = ?, slug = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM submission_revisions
             WHERE id = ? AND status IN ('pending', 'in_review')
           )`,
      )
      .bind(
        buildJsonToStore,
        buildHash,
        validated.meta.title,
        validated.meta.credit,
        validated.meta.era,
        validated.meta.summary,
        validated.meta.strategy,
        extrasJsonToStore,
        tagsJsonToStore,
        rev.evidence_json,
        metaJsonToStore,
        effectiveReviewer,
        effectiveNote,
        nowIso,
        nowIso,
        revisionNumber,
        historyJson,
        slug,
        nowIso,
        live.id,
        rev.id,
      ),
    ctx.db
      .prepare(
        `UPDATE submission_revisions
         SET status = 'approved', reviewer_note = ?, reviewer = ?, reviewed_at = ?,
             approved_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'in_review')
           AND EXISTS (
             SELECT 1 FROM submissions
             WHERE id = ? AND updated_at = ? AND revision_number = ? AND build_hash = ?
               AND reviewer IS ? AND reviewer_note IS ? AND status = 'approved'
           )`,
      )
      .bind(
        effectiveNote,
        effectiveReviewer,
        nowIso,
        nowIso,
        nowIso,
        rev.id,
        live.id,
        nowIso,
        revisionNumber,
        buildHash,
        effectiveReviewer,
        effectiveNote,
      ),
    ctx.db
      .prepare(
        `UPDATE submission_revisions
         SET status = 'superseded', updated_at = ?
         WHERE submission_id = ? AND id != ? AND status IN ('pending', 'in_review')
           AND EXISTS (
             SELECT 1 FROM submissions
             WHERE id = ? AND updated_at = ? AND revision_number = ? AND build_hash = ?
               AND reviewer IS ? AND reviewer_note IS ? AND status = 'approved'
           )`,
      )
      .bind(
        nowIso,
        live.id,
        rev.id,
        live.id,
        nowIso,
        revisionNumber,
        buildHash,
        effectiveReviewer,
        effectiveNote,
      ),
  ];
  if (pruneRows.length > 0) {
    const placeholders = pruneRows.map(() => '?').join(', ');
    batchStatements.push(
      ctx.db
        .prepare(
          `DELETE FROM submission_revisions
           WHERE id IN (${placeholders})
             AND EXISTS (
               SELECT 1 FROM submissions
               WHERE id = ? AND updated_at = ? AND revision_number = ? AND build_hash = ?
                 AND reviewer IS ? AND reviewer_note IS ? AND status = 'approved'
             )`,
        )
        .bind(
          ...pruneRows.map((row) => row.id),
          live.id,
          nowIso,
          revisionNumber,
          buildHash,
          effectiveReviewer,
          effectiveNote,
        ),
    );
  }

  let results: Array<{ meta?: { changes?: number } }>;
  try {
    results = (await ctx.db.batch(batchStatements)) as Array<{ meta?: { changes?: number } }>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique|constraint/i.test(message)) {
      return adminError(
        ctx,
        409,
        'duplicate_build_hash',
        'Another submission already uses this build.',
      );
    }
    throw error;
  }
  const applied = Number(results[0]?.meta?.changes ?? 0) === 1;
  if (!applied) {
    const current = await loadRevisionById(ctx.db, rev.id);
    return adminError(ctx, 409, 'revision_not_open', 'Revision is no longer open for review.', {
      ...(current ? { status: current.status } : {}),
    });
  }

  // Public list caches must reflect the in-place update immediately.
  await invalidateListCaches(
    ctx.db,
    [CACHE_META_PENDING_KEY, CACHE_META_APPROVED_KEY],
    nowIso,
    ctx.kv,
  );

  const updatedRow = await loadSubmissionById(ctx.db, live.id);
  const updatedRev = await loadRevisionById(ctx.db, rev.id);
  if (!updatedRow || !updatedRev) {
    return adminError(ctx, 500, 'internal_error', 'Revision could not be applied.');
  }
  const voteEntries = await makeVoteEntriesForRows(ctx.db, [updatedRow], nowIso);
  const submissionDetail = adminDetailFromRow(
    updatedRow,
    voteEntries.get(updatedRow.id) ?? buildVoteSummaryEntry(updatedRow.id, undefined, nowIso),
  );
  return revisionJson(ctx, {
    ok: true,
    published: true,
    revision: adminRevisionDetail(updatedRev, updatedRow.supersedes),
    submission: submissionDetail,
  });
}

// ---------------------------------------------------------------------------
// Admin routing for /v1/admin/revision-queue + /v1/admin/revisions/:id
// ---------------------------------------------------------------------------

export async function handleAdminRevisions(
  request: Request,
  ctx: AtlasContext,
  path: string,
): Promise<Response> {
  const auth = await verifyAdminRequest(request, ctx.env, ctx.db);
  if (!auth.ok) {
    return adminError(
      ctx,
      auth.status,
      auth.error,
      auth.message,
      {},
      auth.retryAfter ? { 'Retry-After': String(auth.retryAfter) } : undefined,
    );
  }

  if (path === '/v1/admin/revision-queue') {
    if (request.method !== 'GET') {
      return revisionJson(
        ctx,
        { ok: false, error: 'method_not_allowed', message: 'Only GET is supported for this endpoint.' },
        405,
        { Allow: 'GET, OPTIONS' },
      );
    }
    return handleAdminRevisionQueue(ctx, new URL(request.url));
  }

  const match = /^\/v1\/admin\/revisions\/([^/]+)$/.exec(path);
  const id = match ? decodeIdSegment(match[1]) : null;
  if (!id) return adminError(ctx, 400, 'invalid_id', 'Revision id is invalid.');
  if (request.method === 'GET') return handleAdminRevisionDetail(ctx, id);
  if (request.method === 'PATCH') return handleAdminRevisionPatch(request, ctx, id);
  return revisionJson(
    ctx,
    { ok: false, error: 'method_not_allowed', message: 'Use GET or PATCH.' },
    405,
    { Allow: 'GET, PATCH, OPTIONS' },
  );
}
