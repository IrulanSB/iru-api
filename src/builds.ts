/**
 * Legacy cloud-build endpoints (/v1/me/builds*) kept response-compatible for
 * already-deployed v4.7 frontend clients. Storage now lives in BACKUP_DB:
 * saves create version snapshots, deletes move builds to the 30-day trash, and
 * the raised limits/budgets from backup_store.ts apply.
 */
import {
  BUILD_LIMITS,
  authFailureResponse,
  authenticateRequest,
  type AccountsContext,
  type PublicUser,
} from './accounts';
import { readJsonBody } from './atlas';
import {
  BUILD_BODY_MAX_BYTES,
  BUILD_ID_RE,
  BUILD_PAGE_SIZE,
  DELETE_BODY_MAX_BYTES,
  IMPORT_BODY_MAX_BYTES,
  applyDeleteCore,
  applyPutCore,
  chargeLegacyWriteBudget,
  legacyFailureResponse,
  loadBackupBuild,
  parseSinceCursor,
  precheckBackupQuotas,
  validateBuildInput,
  type ValidatedBuildInput,
} from './backup';
import {
  BACKUP_LIMITS,
  backupItemFromRow,
  maybeMigrateLegacyBuilds,
  refundAccountCredits,
  refundGlobalCredits,
  type BackupBuildRow,
  type PublicBuildItemLike,
} from './backup_store';
import { isRecord, jsonResponse } from './core';

export {
  BUILD_BODY_MAX_BYTES,
  BUILD_ID_RE,
  DELETE_BODY_MAX_BYTES,
  IMPORT_BODY_MAX_BYTES,
  validateBuildInput,
} from './backup';

const BUILD_COLUMNS =
  'user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes, created_at, updated_at, deleted_at, trash_expires_at, content_hash';

function buildJson(ctx: AccountsContext, body: unknown, status: number = 200): Response {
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

async function requireUser(
  request: Request,
  ctx: AccountsContext,
): Promise<{ ok: true; user: PublicUser } | { ok: false; response: Response }> {
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return { ok: false, response: authFailureResponse(auth, ctx.corsOrigin) };
  return { ok: true, user: auth.session.user };
}

async function queryUserBuilds(
  ctx: AccountsContext,
  userId: string,
  sinceIso: string | null,
): Promise<BackupBuildRow[]> {
  const db = ctx.backupDb;
  if (!db) return [];
  const res =
    sinceIso === null
      ? await db
          .prepare(
            `SELECT ${BUILD_COLUMNS} FROM backup_builds
             WHERE user_id = ?
             ORDER BY updated_at ASC, id ASC
             LIMIT ?`,
          )
          .bind(userId, BUILD_PAGE_SIZE + 1)
          .all<BackupBuildRow>()
      : await db
          .prepare(
            `SELECT ${BUILD_COLUMNS} FROM backup_builds
             WHERE user_id = ? AND updated_at >= ?
             ORDER BY updated_at ASC, id ASC
             LIMIT ?`,
          )
          .bind(userId, sinceIso, BUILD_PAGE_SIZE + 1)
          .all<BackupBuildRow>();
  return Array.isArray(res.results) ? res.results : [];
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
  if (!ctx.backupDb) {
    return buildError(ctx, 503, 'database_unavailable', 'Cloud build storage is temporarily unavailable.');
  }
  const userId = auth.user.id;
  const sinceParsed = parseSinceCursor(url.searchParams.get('since'));
  if (!sinceParsed.ok) {
    return buildError(ctx, 400, 'invalid_since', 'since must be an ISO-8601 timestamp or millisecond cursor.');
  }
  const sinceIso = sinceParsed.sinceIso;
  const nowIso = new Date().toISOString();
  await maybeMigrateLegacyBuilds(ctx.db, ctx.backupDb, userId, nowIso);

  const rows = await queryUserBuilds(ctx, userId, sinceIso);
  const hasMore = rows.length > BUILD_PAGE_SIZE;
  const items = rows.slice(0, BUILD_PAGE_SIZE).map(backupItemFromRow);
  const nextSince = hasMore && items.length > 0 ? items[items.length - 1].updatedAt : null;

  const maxRow = await ctx.backupDb
    .prepare('SELECT MAX(updated_at) AS max_updated FROM backup_builds WHERE user_id = ?')
    .bind(userId)
    .first<{ max_updated: string | null }>();
  let latestUpdatedAt = maxRow?.max_updated ?? null;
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
  if (!ctx.backupDb) {
    return buildError(ctx, 503, 'database_unavailable', 'Cloud build storage is temporarily unavailable.');
  }
  if (!BUILD_ID_RE.test(id)) {
    return buildError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
  }
  const nowIso = new Date().toISOString();
  await maybeMigrateLegacyBuilds(ctx.db, ctx.backupDb, auth.user.id, nowIso);
  const row = await loadBackupBuild(ctx.backupDb, auth.user.id, id);
  if (!row) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  return buildJson(ctx, { ok: true, item: backupItemFromRow(row) });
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
  if (!ctx.backupDb) {
    return buildError(ctx, 503, 'database_unavailable', 'Cloud build storage is temporarily unavailable.');
  }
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
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await maybeMigrateLegacyBuilds(ctx.db, ctx.backupDb, userId, nowIso);
  const rejected = await chargeLegacyWriteBudget(
    ctx,
    ctx.backupDb,
    userId,
    BACKUP_LIMITS.saveCreditCost,
    nowMs,
  );
  if (rejected) return rejected;
  const result = await applyPutCore(ctx.backupDb, userId, id, v, v.baseVersion, nowIso);
  if (!result.ok || result.unchanged === true) {
    // Non-writing failure (404/409/413) or identical-content no-op: refund.
    await refundAccountCredits(ctx.backupDb, userId, BACKUP_LIMITS.saveCreditCost, nowMs);
    await refundGlobalCredits(ctx.backupDb, BACKUP_LIMITS.saveCreditCost, nowMs);
    if (!result.ok) return legacyFailureResponse(ctx, result);
  } else if (result.coalesced === true) {
    // Coalesced update keeps the full global write weight but discounts account credits.
    await refundAccountCredits(
      ctx.backupDb,
      userId,
      BACKUP_LIMITS.saveCreditCost - BACKUP_LIMITS.coalescedSaveCreditCost,
      nowMs,
    );
  }
  if (!result.ok) return legacyFailureResponse(ctx, result);
  return buildJson(
    ctx,
    {
      ok: true,
      created: result.created,
      item: result.item,
      ...(result.unchanged === true ? { unchanged: true } : {}),
      ...(result.coalesced === true ? { coalesced: true } : {}),
    },
    result.created ? 201 : 200,
  );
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
  if (new TextEncoder().encode(rawBody).length > DELETE_BODY_MAX_BYTES) {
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
  if (!ctx.backupDb) {
    return buildError(ctx, 503, 'database_unavailable', 'Cloud build storage is temporarily unavailable.');
  }
  if (!BUILD_ID_RE.test(id)) {
    return buildError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
  }
  const parsedVersion = await parseDeleteBaseVersion(request, url);
  if (!parsedVersion.ok) {
    return buildError(ctx, parsedVersion.status, parsedVersion.error, parsedVersion.message, {
      ...(parsedVersion.fieldErrors ? { fieldErrors: parsedVersion.fieldErrors } : {}),
    });
  }
  const userId = auth.user.id;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await maybeMigrateLegacyBuilds(ctx.db, ctx.backupDb, userId, nowIso);
  const existing = await loadBackupBuild(ctx.backupDb, userId, id);
  if (!existing) return buildError(ctx, 404, 'build_not_found', 'Build not found.');
  if (existing.deleted_at !== null) {
    return buildJson(ctx, { ok: true, alreadyDeleted: true, item: backupItemFromRow(existing) });
  }
  const rejected = await chargeLegacyWriteBudget(
    ctx,
    ctx.backupDb,
    userId,
    BACKUP_LIMITS.deleteCreditCost,
    nowMs,
  );
  if (rejected) return rejected;
  const result = await applyDeleteCore(ctx.backupDb, userId, id, parsedVersion.baseVersion, nowIso);
  if (!result.ok || result.alreadyDeleted) {
    // Non-writing failure (404/409) or race already-deleted: refund.
    await refundAccountCredits(ctx.backupDb, userId, BACKUP_LIMITS.deleteCreditCost, nowMs);
    await refundGlobalCredits(ctx.backupDb, BACKUP_LIMITS.deleteCreditCost, nowMs);
    if (!result.ok) return legacyFailureResponse(ctx, result);
  }
  return buildJson(ctx, { ok: true, alreadyDeleted: result.alreadyDeleted, item: result.item });
}

// ---------------------------------------------------------------------------
// POST /v1/me/builds/import
// ---------------------------------------------------------------------------

interface PreparedImportItem {
  id: string;
  title: string;
  build: Record<string, unknown>;
  meta: Record<string, unknown>;
  input: ValidatedBuildInput;
}

interface PreparedEntry {
  item: PreparedImportItem;
  index: number;
}

interface ImportSkipped {
  id: string;
  reason: 'exists' | 'deleted' | 'duplicate_id' | 'quota_exceeded';
  server: PublicBuildItemLike | null;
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
  if (!ctx.backupDb) {
    return buildError(ctx, 503, 'database_unavailable', 'Cloud build storage is temporarily unavailable.');
  }
  const userId = auth.user.id;
  const db = ctx.backupDb;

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
  let totalBuildBytes = 0;
  let totalActiveBytes = 0;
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
    totalBuildBytes += v.sizeBytes;
    totalActiveBytes += v.totalBytes;
    prepared.push({
      index,
      item: {
        id: rawId as string,
        title: v.title,
        build: v.build,
        meta: v.meta,
        input: v,
      },
    });
  }

  if (itemErrors.length > 0) {
    const status = maxErrorStatus === 413 ? 413 : 400;
    return buildError(ctx, status, 'invalid_import', 'Import contains invalid builds.', { itemErrors });
  }
  if (totalBuildBytes > BACKUP_LIMITS.maxActiveBytes || totalActiveBytes > BACKUP_LIMITS.maxActiveBytes) {
    return buildError(
      ctx,
      413,
      'storage_quota_exceeded',
      `Import exceeds the ${BACKUP_LIMITS.maxActiveBytes}-byte total build storage limit.`,
      {
        limits: {
          maxActiveBuilds: BACKUP_LIMITS.maxActiveBuilds,
          maxActiveBytes: BACKUP_LIMITS.maxActiveBytes,
        },
      },
    );
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);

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

  // Load any existing rows (active, trash or tombstone) for the unique ids.
  const existingById = new Map<string, BackupBuildRow>();
  if (uniqueEntries.length > 0) {
    const placeholders = uniqueEntries.map(() => '?').join(', ');
    const res = await db
      .prepare(
        `SELECT ${BUILD_COLUMNS} FROM backup_builds
         WHERE user_id = ? AND id IN (${placeholders})`,
      )
      .bind(userId, ...uniqueEntries.map((e) => e.item.id))
      .all<BackupBuildRow>();
    for (const row of Array.isArray(res.results) ? res.results : []) existingById.set(row.id, row);
  }

  const existingSkipped = new Map<string, ImportSkipped>();
  const candidates: PreparedImportItem[] = [];
  for (const entry of uniqueEntries) {
    const item = entry.item;
    const existingRow = existingById.get(item.id);
    if (existingRow) {
      existingSkipped.set(item.id, {
        id: item.id,
        reason: existingRow.deleted_at != null ? 'deleted' : 'exists',
        server: backupItemFromRow(existingRow),
      });
    } else {
      candidates.push(item);
    }
  }

  if (candidates.length > 0) {
    const newBytes = candidates.reduce((sum, item) => sum + item.input.totalBytes, 0);
    const pre = await precheckBackupQuotas(db, userId, {
      activeCount: candidates.length,
      activeBytes: newBytes,
      versionsBytes: newBytes,
    });
    if (pre) return legacyFailureResponse(ctx, pre);
    const rejected = await chargeLegacyWriteBudget(
      ctx,
      db,
      userId,
      BACKUP_LIMITS.saveCreditCost,
      nowMs,
    );
    if (rejected) return rejected;
  }

  const createdById = new Map<string, PublicBuildItemLike>();
  const quotaSkippedIds = new Set<string>();
  for (const item of candidates) {
    const result = await applyPutCore(db, userId, item.id, item.input, null, nowIso);
    if (result.ok) {
      createdById.set(item.id, result.item);
    } else if (result.status === 409 || result.status === 413) {
      quotaSkippedIds.add(item.id);
    } else {
      quotaSkippedIds.add(item.id);
    }
  }

  const uniqueItems = uniqueEntries.map((e) => e.item);
  if (candidates.length > 0 && createdById.size === 0) {
    // Every candidate lost a race / failed without writing: refund flat import charge.
    await refundAccountCredits(db, userId, BACKUP_LIMITS.saveCreditCost, nowMs);
    await refundGlobalCredits(db, BACKUP_LIMITS.saveCreditCost, nowMs);
  }

  const created: PublicBuildItemLike[] = uniqueItems
    .map((item) => createdById.get(item.id))
    .filter((item): item is PublicBuildItemLike => item !== undefined);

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
      const row = await loadBackupBuild(db, userId, item.id);
      if (row) {
        skipped.push({
          id: item.id,
          reason: row.deleted_at != null ? 'deleted' : 'exists',
          server: backupItemFromRow(row),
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
