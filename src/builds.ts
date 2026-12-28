/**
 * Workstream D Phase 1: per-user cloud builds (D1 `user_builds`).
 *
 * Every endpoint authenticates the bearer session first and scopes every query
 * by `user_id`; another user's build id behaves exactly like a missing id (404).
 * Client-generated ids are namespaced per user via the composite primary key
 * (user_id, id). Updates and deletes are conditional on the current `version`
 * so concurrent writers cannot silently overwrite each other (409 + server copy).
 * Deletes write tombstones (deleted_at, version+1, payload cleared) that keep
 * propagating through GET /v1/me/builds?since= while freeing quota.
 */
import {
  BUILD_LIMITS,
  authFailureResponse,
  authenticateRequest,
  type AccountsContext,
  type PublicUser,
} from './accounts';
import { readJsonBody } from './atlas';
import { isRecord, jsonResponse, type D1DatabaseLike } from './core';

export const BUILD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Single-build PUT body cap (build ≤128 KB + meta ≤16 KB + title/overhead). */
export const BUILD_BODY_MAX_BYTES = 192 * 1024;
/** Import body cap: ≤2 MB build JSON + ≤50 × 16 KB meta + titles/overhead. */
export const IMPORT_BODY_MAX_BYTES = 4 * 1024 * 1024;
export const DELETE_BODY_MAX_BYTES = 1024;
export const BUILD_PAGE_SIZE = BUILD_LIMITS.maxPageSize;

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

// ---------------------------------------------------------------------------
// Rows + public item shape
// ---------------------------------------------------------------------------

export interface UserBuildRow {
  user_id: string;
  id: string;
  title: string;
  build_json: string;
  meta_json: string;
  version: number;
  size_bytes: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface PublicBuildItem {
  id: string;
  title: string;
  build: unknown;
  meta: unknown;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

const BUILD_COLUMNS =
  'user_id, id, title, build_json, meta_json, version, size_bytes, created_at, updated_at, deleted_at';

/** Tombstones expose only identity/version/timestamps; build and meta are null. */
export function buildItemFromRow(row: UserBuildRow): PublicBuildItem {
  const deletedAt = row.deleted_at ?? null;
  if (deletedAt !== null) {
    return {
      id: row.id,
      title: row.title,
      build: null,
      meta: null,
      version: Number(row.version),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt,
    };
  }
  let build: unknown = null;
  let meta: unknown = {};
  try {
    build = JSON.parse(row.build_json);
  } catch {
    build = null;
  }
  try {
    meta = JSON.parse(row.meta_json);
  } catch {
    meta = {};
  }
  return {
    id: row.id,
    title: row.title,
    build,
    meta,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: null,
  };
}

async function loadUserBuild(
  db: D1DatabaseLike,
  userId: string,
  id: string,
): Promise<UserBuildRow | null> {
  return db
    .prepare(`SELECT ${BUILD_COLUMNS} FROM user_builds WHERE user_id = ? AND id = ?`)
    .bind(userId, id)
    .first<UserBuildRow>();
}

async function queryUserBuilds(
  db: D1DatabaseLike,
  sql: string,
  ...params: unknown[]
): Promise<UserBuildRow[]> {
  const result = await db.prepare(sql).bind(...params).all<UserBuildRow>();
  return Array.isArray(result.results) ? result.results : [];
}

async function loadQuotaUsage(
  db: D1DatabaseLike,
  userId: string,
  excludeId: string,
): Promise<{ activeCount: number; activeBytes: number }> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS active_count, COALESCE(SUM(size_bytes), 0) AS active_bytes
       FROM user_builds
       WHERE user_id = ? AND deleted_at IS NULL AND id != ?`,
    )
    .bind(userId, excludeId)
    .first<{ active_count: number; active_bytes: number }>();
  return {
    activeCount: Number(row?.active_count ?? 0),
    activeBytes: Number(row?.active_bytes ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Trims, collapses whitespace, strips control characters and bounds to 120 chars. */
export function normalizeBuildTitle(
  raw: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') return { ok: false, message: 'Title must be a string.' };
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if ([...cleaned].length > BUILD_LIMITS.maxTitleLength) {
    return { ok: false, message: `Title must be at most ${BUILD_LIMITS.maxTitleLength} characters.` };
  }
  return { ok: true, value: cleaned };
}

export interface ValidatedBuildInput {
  title: string;
  build: Record<string, unknown>;
  meta: Record<string, unknown>;
  buildJson: string;
  metaJson: string;
  sizeBytes: number;
  baseVersion: number | null;
}

export type BuildInputResult =
  | { ok: true; value: ValidatedBuildInput }
  | {
      ok: false;
      status: 400 | 413;
      error: string;
      message: string;
      fieldErrors: Record<string, string>;
    };

export function validateBuildInput(input: {
  title?: unknown;
  build?: unknown;
  meta?: unknown;
  baseVersion?: unknown;
}): BuildInputResult {
  const fieldErrors: Record<string, string> = {};
  const titleResult = normalizeBuildTitle(input.title);
  if (!titleResult.ok) fieldErrors.title = titleResult.message;

  if (!isRecord(input.build)) fieldErrors.build = 'Build must be a JSON object.';

  let meta: Record<string, unknown> = {};
  if (input.meta !== undefined && input.meta !== null) {
    if (!isRecord(input.meta)) fieldErrors.meta = 'Meta must be a JSON object.';
    else meta = input.meta;
  }

  let baseVersion: number | null = null;
  if (input.baseVersion !== undefined && input.baseVersion !== null) {
    if (
      typeof input.baseVersion !== 'number' ||
      !Number.isInteger(input.baseVersion) ||
      input.baseVersion < 1
    ) {
      fieldErrors.baseVersion = 'baseVersion must be a positive integer or null.';
    } else {
      baseVersion = input.baseVersion;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_build',
      message: 'Build payload is invalid.',
      fieldErrors,
    };
  }

  const build = input.build as Record<string, unknown>;
  const buildJson = JSON.stringify(build);
  const metaJson = JSON.stringify(meta);
  const sizeBytes = utf8Bytes(buildJson);
  const metaBytes = utf8Bytes(metaJson);
  const sizeErrors: Record<string, string> = {};
  if (sizeBytes > BUILD_LIMITS.maxBuildBytes) {
    sizeErrors.build = `Build JSON must be at most ${BUILD_LIMITS.maxBuildBytes} bytes.`;
  }
  if (metaBytes > BUILD_LIMITS.maxMetaBytes) {
    sizeErrors.meta = `Meta JSON must be at most ${BUILD_LIMITS.maxMetaBytes} bytes.`;
  }
  if (Object.keys(sizeErrors).length > 0) {
    const buildTooBig = sizeErrors.build !== undefined;
    return {
      ok: false,
      status: 413,
      error: buildTooBig ? 'build_too_large' : 'meta_too_large',
      message: buildTooBig ? sizeErrors.build : sizeErrors.meta,
      fieldErrors: sizeErrors,
    };
  }
  return {
    ok: true,
    value: {
      title: titleResult.ok ? titleResult.value : '',
      build,
      meta,
      buildJson,
      metaJson,
      sizeBytes,
      baseVersion,
    },
  };
}

export function parseSinceCursor(
  raw: string | null,
): { ok: true; sinceIso: string | null } | { ok: false } {
  if (raw === null) return { ok: true, sinceIso: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, sinceIso: null };
  let ms: number;
  if (/^\d{1,16}$/.test(trimmed)) {
    ms = Number(trimmed);
    if (!Number.isSafeInteger(ms)) return { ok: false };
  } else {
    if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return { ok: false };
    ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return { ok: false };
  }
  try {
    return { ok: true, sinceIso: new Date(ms).toISOString() };
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function buildJson(
  ctx: AccountsContext,
  body: unknown,
  status: number = 200,
): Response {
  return jsonResponse(body, { status, corsOrigin: ctx.corsOrigin, cacheControl: 'no-store' });
}

function buildError(
  ctx: AccountsContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return buildJson(ctx, { ok: false, error, message, ...extra }, status);
}

function conflictResponse(ctx: AccountsContext, server: PublicBuildItem | null): Response {
  return buildError(
    ctx,
    409,
    'version_conflict',
    'Build version conflict; merge with the server copy and retry.',
    { server },
  );
}

function quotaLimits(): { maxActiveBuilds: number; maxActiveBytes: number } {
  return {
    maxActiveBuilds: BUILD_LIMITS.maxActiveBuilds,
    maxActiveBytes: BUILD_LIMITS.maxActiveBytes,
  };
}

async function quotaExceededResponse(
  ctx: AccountsContext,
  userId: string,
  excludeId: string,
  newSizeBytes: number,
): Promise<Response> {
  const usage = await loadQuotaUsage(ctx.db, userId, excludeId);
  if (usage.activeCount + 1 > BUILD_LIMITS.maxActiveBuilds) {
    return buildError(
      ctx,
      409,
      'build_quota_exceeded',
      `Active build limit reached (max ${BUILD_LIMITS.maxActiveBuilds}). Delete a build before adding another.`,
      {
        limits: quotaLimits(),
        usage: { buildsCount: usage.activeCount, bytesUsed: usage.activeBytes },
      },
    );
  }
  if (usage.activeBytes + newSizeBytes > BUILD_LIMITS.maxActiveBytes) {
    return buildError(
      ctx,
      413,
      'storage_quota_exceeded',
      `Active build storage limit exceeded (max ${BUILD_LIMITS.maxActiveBytes} bytes).`,
      {
        limits: quotaLimits(),
        usage: { buildsCount: usage.activeCount, bytesUsed: usage.activeBytes },
      },
    );
  }
  return buildError(ctx, 409, 'build_quota_exceeded', 'Build quota exceeded.', {
    limits: quotaLimits(),
    usage: { buildsCount: usage.activeCount, bytesUsed: usage.activeBytes },
  });
}

async function requireUser(
  request: Request,
  ctx: AccountsContext,
): Promise<{ ok: true; user: PublicUser } | { ok: false; response: Response }> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return { ok: false, response: authFailureResponse(auth, ctx.corsOrigin) };
  return { ok: true, user: auth.session.user };
}

// ---------------------------------------------------------------------------
// GET /v1/me/builds?since=<ISO or ms cursor>
// ---------------------------------------------------------------------------

export async function handleBuildList(
  request: Request,
  ctx: AccountsContext,
  url: URL,
): Promise<Response> {
  const auth = await requireUser(request, ctx);
  if (!auth.ok) return auth.response;
  const userId = auth.user.id;

  const sinceParsed = parseSinceCursor(url.searchParams.get('since'));
  if (!sinceParsed.ok) {
    return buildError(ctx, 400, 'invalid_since', 'since must be an ISO-8601 timestamp or millisecond cursor.');
  }
  const sinceIso = sinceParsed.sinceIso;

  // `since` is inclusive (updated_at >= since) so writes sharing the cursor
  // timestamp are never skipped; boundary items are safe to merge by id+version.
  const rows =
    sinceIso === null
      ? await queryUserBuilds(
          ctx.db,
          `SELECT ${BUILD_COLUMNS} FROM user_builds
           WHERE user_id = ?
           ORDER BY updated_at ASC, id ASC
           LIMIT ?`,
          userId,
          BUILD_PAGE_SIZE + 1,
        )
      : await queryUserBuilds(
          ctx.db,
          `SELECT ${BUILD_COLUMNS} FROM user_builds
           WHERE user_id = ? AND updated_at >= ?
           ORDER BY updated_at ASC, id ASC
           LIMIT ?`,
          userId,
          sinceIso,
          BUILD_PAGE_SIZE + 1,
        );

  const hasMore = rows.length > BUILD_PAGE_SIZE;
  const items = rows.slice(0, BUILD_PAGE_SIZE).map(buildItemFromRow);
  const nextSince = hasMore && items.length > 0 ? items[items.length - 1].updatedAt : null;

  const maxRow = await ctx.db
    .prepare('SELECT MAX(updated_at) AS max_updated FROM user_builds WHERE user_id = ?')
    .bind(userId)
    .first<{ max_updated: string | null }>();
  let latestUpdatedAt: string | null = maxRow?.max_updated ?? null;
  if (sinceIso !== null && (latestUpdatedAt === null || sinceIso > latestUpdatedAt)) {
    latestUpdatedAt = sinceIso;
  }
  return buildJson(ctx, { ok: true, items, latestUpdatedAt, hasMore, nextSince });
}

// ---------------------------------------------------------------------------
// GET /v1/me/builds/:id
// ---------------------------------------------------------------------------

export async function handleBuildGet(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  const auth = await requireUser(request, ctx);
  if (!auth.ok) return auth.response;
  if (!BUILD_ID_RE.test(id)) {
    return buildError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
  }
  const row = await loadUserBuild(ctx.db, auth.user.id, id);
  if (!row) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  return buildJson(ctx, { ok: true, item: buildItemFromRow(row) });
}

// ---------------------------------------------------------------------------
// PUT /v1/me/builds/:id
// ---------------------------------------------------------------------------

export async function handleBuildPut(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  const auth = await requireUser(request, ctx);
  if (!auth.ok) return auth.response;
  if (!BUILD_ID_RE.test(id)) {
    return buildError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
  }
  const parsedBody = await readJsonBody(request, BUILD_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return buildError(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const validation = validateBuildInput(parsedBody.body);
  if (!validation.ok) {
    return buildError(ctx, validation.status, validation.error, validation.message, {
      fieldErrors: validation.fieldErrors,
    });
  }
  const v = validation.value;
  const userId = auth.user.id;
  const nowIso = new Date().toISOString();

  if (v.baseVersion === null) {
    // Create intent. The guarded INSERT ... SELECT enforces the active-build
    // count and byte quotas atomically in a single statement.
    const insert = await ctx.db
      .prepare(
        `INSERT OR IGNORE INTO user_builds (
           user_id, id, title, build_json, meta_json, version, size_bytes,
           created_at, updated_at, deleted_at
         )
         SELECT ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL
         WHERE (SELECT COUNT(*) FROM user_builds WHERE user_id = ? AND deleted_at IS NULL) < ?
           AND (SELECT COALESCE(SUM(size_bytes), 0) FROM user_builds WHERE user_id = ? AND deleted_at IS NULL) + ? <= ?`,
      )
      .bind(
        userId,
        id,
        v.title,
        v.buildJson,
        v.metaJson,
        v.sizeBytes,
        nowIso,
        nowIso,
        userId,
        BUILD_LIMITS.maxActiveBuilds,
        userId,
        v.sizeBytes,
        BUILD_LIMITS.maxActiveBytes,
      )
      .run();
    if (Number(insert.meta?.changes ?? 0) === 1) {
      const row = await loadUserBuild(ctx.db, userId, id);
      if (!row) return buildError(ctx, 500, 'internal_error', 'Build could not be loaded.');
      return buildJson(ctx, { ok: true, created: true, item: buildItemFromRow(row) }, 201);
    }
    const existing = await loadUserBuild(ctx.db, userId, id);
    if (existing) return conflictResponse(ctx, buildItemFromRow(existing));
    return quotaExceededResponse(ctx, userId, id, v.sizeBytes);
  }

  // Update intent: baseVersion must equal the current version. The conditional
  // UPDATE with the byte-quota guard prevents lost updates and quota races.
  const update = await ctx.db
    .prepare(
      `UPDATE user_builds
       SET title = ?, build_json = ?, meta_json = ?, version = version + 1,
           size_bytes = ?, updated_at = ?
       WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NULL
         AND (SELECT COALESCE(SUM(size_bytes), 0) FROM user_builds
              WHERE user_id = ? AND deleted_at IS NULL AND id != ?) + ? <= ?`,
    )
    .bind(
      v.title,
      v.buildJson,
      v.metaJson,
      v.sizeBytes,
      nowIso,
      userId,
      id,
      v.baseVersion,
      userId,
      id,
      v.sizeBytes,
      BUILD_LIMITS.maxActiveBytes,
    )
    .run();
  if (Number(update.meta?.changes ?? 0) === 1) {
    const row = await loadUserBuild(ctx.db, userId, id);
    if (!row) return buildError(ctx, 500, 'internal_error', 'Build could not be loaded.');
    return buildJson(ctx, { ok: true, created: false, item: buildItemFromRow(row) });
  }
  const existing = await loadUserBuild(ctx.db, userId, id);
  if (!existing) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  if (existing.deleted_at !== null || Number(existing.version) !== v.baseVersion) {
    return conflictResponse(ctx, buildItemFromRow(existing));
  }
  const usage = await loadQuotaUsage(ctx.db, userId, id);
  if (usage.activeBytes + v.sizeBytes > BUILD_LIMITS.maxActiveBytes) {
    return quotaExceededResponse(ctx, userId, id, v.sizeBytes);
  }
  // A concurrent writer changed the row between the guarded UPDATE and reload.
  const latest = await loadUserBuild(ctx.db, userId, id);
  if (!latest) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  return conflictResponse(ctx, buildItemFromRow(latest));
}

// ---------------------------------------------------------------------------
// DELETE /v1/me/builds/:id (optional baseVersion in JSON body or query)
// ---------------------------------------------------------------------------

async function parseDeleteBaseVersion(
  request: Request,
  url: URL,
): Promise<
  | { ok: true; baseVersion: number | null }
  | { ok: false; status: number; error: string; message: string; fieldErrors?: Record<string, string> }
> {
  const contentLength = request.headers.get('content-length');
  if (
    contentLength &&
    /^\d+$/.test(contentLength.trim()) &&
    Number(contentLength) > DELETE_BODY_MAX_BYTES
  ) {
    return { ok: false, status: 413, error: 'payload_too_large', message: 'Request body is too large.' };
  }
  let rawBody = '';
  try {
    rawBody = await request.text();
  } catch {
    rawBody = '';
  }
  if (utf8Bytes(rawBody) > DELETE_BODY_MAX_BYTES) {
    return { ok: false, status: 413, error: 'payload_too_large', message: 'Request body is too large.' };
  }
  let rawVersion: unknown = null;
  let hasVersion = false;
  const queryVersion = url.searchParams.get('baseVersion');
  if (queryVersion !== null) {
    rawVersion = queryVersion;
    hasVersion = true;
  }
  if (rawBody.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, status: 400, error: 'invalid_json', message: 'Request body must be valid JSON.' };
    }
    if (!isRecord(parsed)) {
      return { ok: false, status: 400, error: 'invalid_json', message: 'Request body must be a JSON object.' };
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'baseVersion')) {
      rawVersion = parsed.baseVersion;
      hasVersion = true;
    }
  }
  if (!hasVersion || rawVersion === null) return { ok: true, baseVersion: null };
  const numeric =
    typeof rawVersion === 'string' && /^\d+$/.test(rawVersion.trim())
      ? Number(rawVersion.trim())
      : rawVersion;
  if (typeof numeric !== 'number' || !Number.isInteger(numeric) || numeric < 1) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      message: 'baseVersion must be a positive integer.',
      fieldErrors: { baseVersion: 'baseVersion must be a positive integer or null.' },
    };
  }
  return { ok: true, baseVersion: numeric };
}

export async function handleBuildDelete(
  request: Request,
  ctx: AccountsContext,
  id: string,
  url: URL,
): Promise<Response> {
  const auth = await requireUser(request, ctx);
  if (!auth.ok) return auth.response;
  if (!BUILD_ID_RE.test(id)) {
    return buildError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
  }
  const parsedVersion = await parseDeleteBaseVersion(request, url);
  if (!parsedVersion.ok) {
    return buildError(ctx, parsedVersion.status, parsedVersion.error, parsedVersion.message, {
      ...(parsedVersion.fieldErrors ? { fieldErrors: parsedVersion.fieldErrors } : {}),
    });
  }
  const baseVersion = parsedVersion.baseVersion;
  const userId = auth.user.id;

  const existing = await loadUserBuild(ctx.db, userId, id);
  if (!existing) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  if (existing.deleted_at !== null) {
    // Idempotent: repeat deletes (including stale baseVersion retries) succeed
    // without bumping the version again.
    return buildJson(ctx, { ok: true, alreadyDeleted: true, item: buildItemFromRow(existing) });
  }
  if (baseVersion !== null && Number(existing.version) !== baseVersion) {
    return conflictResponse(ctx, buildItemFromRow(existing));
  }

  const nowIso = new Date().toISOString();
  const result = await ctx.db
    .prepare(
      `UPDATE user_builds
       SET deleted_at = ?, updated_at = ?, version = version + 1,
           build_json = 'null', meta_json = 'null', size_bytes = 0
       WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NULL`,
    )
    .bind(nowIso, nowIso, userId, id, existing.version)
    .run();
  const latest = await loadUserBuild(ctx.db, userId, id);
  if (Number(result.meta?.changes ?? 0) !== 1) {
    if (!latest) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
    if (latest.deleted_at !== null) {
      return buildJson(ctx, { ok: true, alreadyDeleted: true, item: buildItemFromRow(latest) });
    }
    // A concurrent update changed the version first.
    return conflictResponse(ctx, buildItemFromRow(latest));
  }
  if (!latest) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  return buildJson(ctx, { ok: true, alreadyDeleted: false, item: buildItemFromRow(latest) });
}

// ---------------------------------------------------------------------------
// POST /v1/me/builds/import
// ---------------------------------------------------------------------------

interface PreparedImportItem {
  id: string;
  title: string;
  build: Record<string, unknown>;
  meta: Record<string, unknown>;
  buildJson: string;
  metaJson: string;
  sizeBytes: number;
}

interface PreparedEntry {
  item: PreparedImportItem;
  index: number;
}

interface ImportSkipped {
  id: string;
  reason: 'exists' | 'deleted' | 'duplicate_id' | 'quota_exceeded';
  server: PublicBuildItem | null;
}

interface ImportItemError {
  index: number;
  id?: string;
  error: string;
  message: string;
  fieldErrors?: Record<string, string>;
}

export async function handleBuildImport(
  request: Request,
  ctx: AccountsContext,
): Promise<Response> {
  const auth = await requireUser(request, ctx);
  if (!auth.ok) return auth.response;
  const userId = auth.user.id;

  const parsedBody = await readJsonBody(request, IMPORT_BODY_MAX_BYTES);
  if (!parsedBody.ok) {
    return buildError(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
  }
  const rawBuilds = parsedBody.body.builds;
  if (
    !Array.isArray(rawBuilds) ||
    rawBuilds.length === 0 ||
    rawBuilds.length > BUILD_LIMITS.maxImportItems
  ) {
    return buildError(
      ctx,
      400,
      'invalid_import',
      `Import must contain between 1 and ${BUILD_LIMITS.maxImportItems} builds.`,
      { fieldErrors: { builds: `Must be an array of 1-${BUILD_LIMITS.maxImportItems} items.` } },
    );
  }

  const itemErrors: ImportItemError[] = [];
  const prepared: PreparedEntry[] = [];
  let totalBytes = 0;
  let maxErrorStatus = 400;

  for (let index = 0; index < rawBuilds.length; index += 1) {
    const raw = rawBuilds[index];
    if (!isRecord(raw)) {
      itemErrors.push({
        index,
        error: 'invalid_build',
        message: 'Build item must be a JSON object.',
      });
      continue;
    }
    const fieldErrors: Record<string, string> = {};
    const rawId = raw.id;
    if (typeof rawId !== 'string' || !BUILD_ID_RE.test(rawId)) {
      fieldErrors.id = 'Build id must match [A-Za-z0-9_-]{8,64}.';
    }
    const validation = validateBuildInput({
      title: raw.title,
      build: raw.build,
      meta: raw.meta,
    });
    if (!validation.ok) {
      Object.assign(fieldErrors, validation.fieldErrors);
      if (validation.status > maxErrorStatus) maxErrorStatus = validation.status;
      itemErrors.push({
        index,
        ...(typeof rawId === 'string' ? { id: rawId } : {}),
        error: validation.error,
        message: validation.message,
        fieldErrors,
      });
      continue;
    }
    if (Object.keys(fieldErrors).length > 0) {
      itemErrors.push({
        index,
        ...(typeof rawId === 'string' ? { id: rawId } : {}),
        error: 'invalid_build',
        message: 'Build item is invalid.',
        fieldErrors,
      });
      continue;
    }
    const v = validation.value;
    totalBytes += v.sizeBytes;
    prepared.push({
      index,
      item: {
        id: rawId as string,
        title: v.title,
        build: v.build,
        meta: v.meta,
        buildJson: v.buildJson,
        metaJson: v.metaJson,
        sizeBytes: v.sizeBytes,
      },
    });
  }

  if (itemErrors.length > 0) {
    const status = maxErrorStatus === 413 ? 413 : 400;
    return buildError(ctx, status, 'invalid_import', 'Import contains invalid builds.', { itemErrors });
  }
  if (totalBytes > BUILD_LIMITS.maxActiveBytes) {
    return buildError(
      ctx,
      413,
      'storage_quota_exceeded',
      `Import exceeds the ${BUILD_LIMITS.maxActiveBytes}-byte total build storage limit.`,
      { limits: quotaLimits() },
    );
  }

  const nowIso = new Date().toISOString();

  // De-duplicate ids inside the request while preserving order.
  const uniqueEntries: PreparedEntry[] = [];
  const duplicateIndexes = new Set<number>();
  const seen = new Set<string>();
  for (const entry of prepared) {
    if (seen.has(entry.item.id)) {
      duplicateIndexes.add(entry.index);
    } else {
      seen.add(entry.item.id);
      uniqueEntries.push(entry);
    }
  }
  const uniqueItems = uniqueEntries.map((entry) => entry.item);

  // Load any existing rows (active or tombstone) for the unique ids in one query.
  const existingById = new Map<string, UserBuildRow>();
  if (uniqueItems.length > 0) {
    const placeholders = uniqueItems.map(() => '?').join(', ');
    const existingRows = await queryUserBuilds(
      ctx.db,
      `SELECT ${BUILD_COLUMNS} FROM user_builds
       WHERE user_id = ? AND id IN (${placeholders})`,
      userId,
      ...uniqueItems.map((item) => item.id),
    );
    for (const row of existingRows) existingById.set(row.id, row);
  }

  const existingSkipped = new Map<string, ImportSkipped>();
  const candidates: PreparedImportItem[] = [];
  for (const item of uniqueItems) {
    const existingRow = existingById.get(item.id);
    if (existingRow) {
      const isDeleted = existingRow.deleted_at != null;
      existingSkipped.set(item.id, {
        id: item.id,
        reason: isDeleted ? 'deleted' : 'exists',
        server: buildItemFromRow(existingRow),
      });
    } else {
      candidates.push(item);
    }
  }

  // Pre-check active quotas for the new items before writing anything.
  if (candidates.length > 0) {
    const usage = await loadQuotaUsage(ctx.db, userId, '');
    const newBytes = candidates.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (usage.activeCount + candidates.length > BUILD_LIMITS.maxActiveBuilds) {
      return buildError(
        ctx,
        409,
        'build_quota_exceeded',
        `Active build limit reached (max ${BUILD_LIMITS.maxActiveBuilds}).`,
        {
          limits: quotaLimits(),
          usage: { buildsCount: usage.activeCount, bytesUsed: usage.activeBytes },
        },
      );
    }
    if (usage.activeBytes + newBytes > BUILD_LIMITS.maxActiveBytes) {
      return buildError(
        ctx,
        413,
        'storage_quota_exceeded',
        `Active build storage limit exceeded (max ${BUILD_LIMITS.maxActiveBytes} bytes).`,
        {
          limits: quotaLimits(),
          usage: { buildsCount: usage.activeCount, bytesUsed: usage.activeBytes },
        },
      );
    }
  }

  const createdById = new Map<string, PublicBuildItem>();
  const quotaSkippedIds = new Set<string>();
  if (candidates.length > 0) {
    // Each guarded INSERT is atomic; D1 batch executes them sequentially in one
    // transaction so the quota guards hold across the whole import.
    const statements = candidates.map((item) =>
      ctx.db
        .prepare(
          `INSERT OR IGNORE INTO user_builds (
             user_id, id, title, build_json, meta_json, version, size_bytes,
             created_at, updated_at, deleted_at
           )
           SELECT ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL
           WHERE (SELECT COUNT(*) FROM user_builds WHERE user_id = ? AND deleted_at IS NULL) < ?
             AND (SELECT COALESCE(SUM(size_bytes), 0) FROM user_builds WHERE user_id = ? AND deleted_at IS NULL) + ? <= ?`,
        )
        .bind(
          userId,
          item.id,
          item.title,
          item.buildJson,
          item.metaJson,
          item.sizeBytes,
          nowIso,
          nowIso,
          userId,
          BUILD_LIMITS.maxActiveBuilds,
          userId,
          item.sizeBytes,
          BUILD_LIMITS.maxActiveBytes,
        ),
    );
    const results = await ctx.db.batch(statements);
    for (let i = 0; i < candidates.length; i += 1) {
      const item = candidates[i];
      const result = results[i];
      if (Number(result?.meta?.changes ?? 0) === 1) {
        createdById.set(item.id, {
          id: item.id,
          title: item.title,
          build: item.build,
          meta: item.meta,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        });
      } else {
        quotaSkippedIds.add(item.id);
      }
    }
  }

  const created: PublicBuildItem[] = uniqueItems
    .map((item) => createdById.get(item.id))
    .filter((item): item is PublicBuildItem => item !== undefined);

  // Report skipped entries in request order (first occurrence of existing ids,
  // every later duplicate occurrence, and any quota race losers).
  const skipped: ImportSkipped[] = [];
  for (const entry of prepared) {
    const item = entry.item;
    if (duplicateIndexes.has(entry.index)) {
      const serverItem = createdById.get(item.id) ?? existingSkipped.get(item.id)?.server ?? null;
      skipped.push({ id: item.id, reason: 'duplicate_id', server: serverItem });
      continue;
    }
    const existing = existingSkipped.get(item.id);
    if (existing) {
      skipped.push(existing);
      continue;
    }
    if (quotaSkippedIds.has(item.id)) {
      const row = await loadUserBuild(ctx.db, userId, item.id);
      if (row) {
        skipped.push({
          id: item.id,
          reason: row.deleted_at != null ? 'deleted' : 'exists',
          server: buildItemFromRow(row),
        });
      } else {
        skipped.push({ id: item.id, reason: 'quota_exceeded', server: null });
      }
    }
  }

  return buildJson(ctx, {
    ok: true,
    created,
    skipped,
    counts: {
      received: rawBuilds.length,
      created: created.length,
      skipped: skipped.length,
    },
  });
}
