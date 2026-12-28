import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest } from './index';
import { SqliteD1 } from './test_d1';
import {
  SUBMISSIONS_APPROVED_KV_KEY,
  SUBMISSIONS_PENDING_KV_KEY,
  TURNSTILE_VERIFY_URL,
  computeBuildHash,
  createBallotToken,
  verifyBallotToken,
  verifyTurnstileToken,
  type VoteSummaryEntry,
} from './atlas';
import type { Env, KVNamespaceLike } from './core';

const MIGRATION_SQL = fs.readFileSync('migrations/0001_init.sql', 'utf8') as string;
const ADMIN_TOKEN = 'test-admin-token-value';
const TURNSTILE_SECRET = 'test-turnstile-secret';
const BALLOT_SECRET = 'test-ballot-secret';

const CLEAN_SUMMARY = 'A sturdy Life party that keeps the team alive through story realms.';
const CLEAN_STRATEGY =
  'Open with the Cleric shield buffs, keep the party topped up, and let the fused attackers grind down each realm boss while protecting the healer.';

function makeBuild(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'build_test_1',
    name: 'Test Build',
    createdAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
    dataVersion: '2026-12-19',
    notes: '',
    specializationId: 'spec:cleric',
    party: [
      {
        id: 'slot_1',
        creatureId: 'creature_test',
        fusionId: null,
        notes: '',
        nether: { enabled: false, note: '' },
      },
    ],
    perkRanks: {},
    anointments: [],
    ascensionAllSpecs: false,
    relics: [],
    cardTargets: {},
    guildTargets: {},
    ...overrides,
  };
}

function makeVariantBuild(tag: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = makeBuild(overrides);
  const party = Array.isArray(base.party) ? [...(base.party as Record<string, unknown>[])] : [];
  if (party[0]) party[0] = { ...party[0], creatureId: `creature_${tag}` };
  return { ...base, party };
}

function makeMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Cleric Angel Wall',
    credit: 'Test Player',
    era: 'story',
    summary: CLEAN_SUMMARY,
    strategy: CLEAN_STRATEGY,
    tags: ['tanky', 'beginner-friendly'],
    ...overrides,
  };
}

function makeSubmissionBody(
  overrides: { build?: Record<string, unknown>; meta?: Record<string, unknown>; turnstileToken?: string; [key: string]: unknown } = {},
): Record<string, unknown> {
  const { build, meta, turnstileToken, ...rest } = overrides;
  return {
    ...rest,
    build: build ?? makeBuild(),
    meta: makeMeta(meta ?? {}),
    turnstileToken: turnstileToken ?? 'valid-token',
  };
}

function makeKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const puts: Array<{ key: string; value: string }> = [];
  const deletes: string[] = [];
  const kv: KVNamespaceLike = {
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
      puts.push({ key, value });
    },
    async delete(key) {
      store.delete(key);
      deletes.push(key);
    },
  };
  return { kv, store, puts, deletes };
}

function makeD1(): SqliteD1 {
  return new SqliteD1(MIGRATION_SQL);
}

function makeEnv(db: SqliteD1, kv?: KVNamespaceLike, extra: Partial<Env> = {}): Env {
  return {
    IRU_KV: kv,
    ATLAS_DB: db,
    GITHUB_OWNER: 'IrulanSB',
    ATLAS_REPO: 'siralim-atlas',
    FE_REPO: 'FE-Field-Guide',
    CACHE_TTL_SECONDS: '3600',
    ALLOWED_ORIGIN: '*',
    ADMIN_TOKEN,
    TURNSTILE_SECRET,
    TURNSTILE_SITE_KEY: 'test-site-key',
    BALLOT_SECRET,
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
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10', ...headers },
    body: JSON.stringify(body),
  });
}

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${ADMIN_TOKEN}`, 'CF-Connecting-IP': '203.0.113.10', ...extra };
}

interface TurnstileCall {
  url: string;
  secret: string | null;
  response: string | null;
}

function installTurnstileMock(options: { success?: (token: string) => boolean } = {}) {
  const calls: TurnstileCall[] = [];
  const success = options.success ?? ((token: string) => token === 'valid-token');
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === TURNSTILE_VERIFY_URL) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const secret = form.get('secret');
      const response = form.get('response');
      calls.push({ url, secret, response });
      return new Response(
        JSON.stringify({
          success: secret === TURNSTILE_SECRET && response !== null && success(response),
          'error-codes': [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch in atlas tests: ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

async function submit(
  env: Env,
  body: Record<string, unknown> = makeSubmissionBody(),
): Promise<{ status: number; json: any }> {
  const res = await handleRequest(
    jsonReq('/v1/atlas/submissions', 'POST', body),
    env,
  );
  return { status: res.status, json: await res.json() };
}

async function castVote(
  env: Env,
  id: string,
  body: Record<string, unknown>,
  ip = '203.0.113.10',
  pathSuffix = 'vote',
): Promise<{ status: number; json: any }> {
  const res = await handleRequest(
    jsonReq(`/v1/atlas/submissions/${id}/${pathSuffix}`, 'POST', body, {
      'CF-Connecting-IP': ip,
    }),
    env,
  );
  return { status: res.status, json: await res.json() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Turnstile + ballot token helpers', () => {
  it('verifies tokens against siteverify and fails closed', async () => {
    const { calls } = installTurnstileMock();
    expect(await verifyTurnstileToken(TURNSTILE_SECRET, 'valid-token', '203.0.113.1')).toEqual({
      ok: true,
      errorCodes: [],
    });
    expect(calls[0].url).toBe(TURNSTILE_VERIFY_URL);
    expect(calls[0].secret).toBe(TURNSTILE_SECRET);
    expect(calls[0].response).toBe('valid-token');
    expect((await verifyTurnstileToken(TURNSTILE_SECRET, 'bad-token')).ok).toBe(false);
    expect((await verifyTurnstileToken(TURNSTILE_SECRET, '')).ok).toBe(false);
  });

  it('logs sanitized siteverify error codes without leaking the secret or token', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({
        success: false,
        'error-codes': ['invalid-input-secret', 'Bad Code <script>', 'invalid-input-secret', 42],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    const token = 'live-token-must-not-be-logged';
    const result = await verifyTurnstileToken(TURNSTILE_SECRET, token, '203.0.113.9');
    expect(result).toEqual({ ok: false, errorCodes: ['invalid-input-secret'] });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('invalid-input-secret');
    expect(logged).not.toContain(TURNSTILE_SECRET);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain('Bad Code');
  });

  it('signs, verifies and rejects tampered anonymous ballot tokens', async () => {
    const token = await createBallotToken('a'.repeat(32), BALLOT_SECRET);
    expect(await verifyBallotToken(token, BALLOT_SECRET)).toBe('a'.repeat(32));
    expect(await verifyBallotToken(`${token}x`, BALLOT_SECRET)).toBeNull();
    expect(await verifyBallotToken(token, 'different-secret')).toBeNull();
    expect(await verifyBallotToken('not-a-token', BALLOT_SECRET)).toBeNull();
  });

  it('computes deterministic build hashes ignoring local build identity fields', async () => {
    const h1 = await computeBuildHash(makeBuild());
    const h2 = await computeBuildHash(
      makeBuild({ id: 'other', name: 'Other name', createdAt: 'x', notes: 'different' }),
    );
    const h3 = await computeBuildHash(makeBuild({ specializationId: 'spec:other' }));
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe('POST /v1/atlas/submissions', () => {
  it('accepts a clean submission as pending, blocks duplicates, and exposes public feeds without internal flags', async () => {
    const db = makeD1();
    const { kv, puts } = makeKv();
    const env = makeEnv(db, kv);
    installTurnstileMock();

    const created = await submit(env);
    expect(created.status).toBe(201);
    expect(created.json.ok).toBe(true);
    const detail = created.json.submission;
    expect(detail.status).toBe('pending');
    expect(detail.id).toMatch(/^sub_[a-f0-9]+$/);
    expect(detail.title).toBe('Cleric Angel Wall');
    expect(detail.meta.title).toBe('Cleric Angel Wall');
    expect(detail.tags).toEqual(['tanky', 'beginner-friendly']);
    expect(detail.build.specializationId).toBe('spec:cleric');
    expect(detail.votes).toMatchObject({ up: 0, down: 0, net: 0, total: 0 });
    expect(JSON.stringify(created.json)).not.toContain('filterReasonCodes');
    expect(JSON.stringify(created.json)).not.toContain('buildHash');
    expect(detail).not.toHaveProperty('held');
    expect(detail).not.toHaveProperty('filter_reason_codes');

    // Duplicate build hash is blocked with 409.
    const duplicate = await submit(env, makeSubmissionBody({ meta: { title: 'Different Title' } }));
    expect(duplicate.status).toBe(409);
    expect(duplicate.json).toMatchObject({ ok: false, error: 'duplicate_submission' });

    // GET detail
    const detailRes = await handleRequest(req(`/v1/atlas/submissions/${detail.id}`), env);
    expect(detailRes.status).toBe(200);
    const detailJson: any = await detailRes.json();
    expect(detailJson.ok).toBe(true);
    expect(detailJson.id).toBe(detail.id);
    expect(detailJson.submission.id).toBe(detail.id);
    expect(detailJson).not.toHaveProperty('filterReasonCodes');

    // Pending feed is aggregate-only (no build, no reviewer/internal flags) and cached in KV.
    const pendingRes = await handleRequest(req('/v1/atlas/pending'), env);
    expect(pendingRes.status).toBe(200);
    const pendingJson: any = await pendingRes.json();
    expect(pendingJson.ok).toBe(true);
    expect(pendingJson.cached).toBe(false);
    expect(pendingJson.pending).toHaveLength(1);
    const item = pendingJson.pending[0];
    expect(item.id).toBe(detail.id);
    expect(item.status).toBe('pending');
    expect(item.votes).toMatchObject({ up: 0, down: 0, net: 0 });
    expect(item.preview.title).toBe('Cleric Angel Wall');
    expect(item).not.toHaveProperty('build');
    expect(item).not.toHaveProperty('held');
    expect(item).not.toHaveProperty('filterReasonCodes');
    expect(item).not.toHaveProperty('reviewerNote');
    expect(puts.some((p) => p.key === SUBMISSIONS_PENDING_KV_KEY)).toBe(true);
    const kvWritesAfterFirst = puts.length;

    // Second pending read comes from KV cache.
    const cachedRes = await handleRequest(req('/v1/atlas/pending'), env);
    const cachedJson: any = await cachedRes.json();
    expect(cachedJson.cached).toBe(true);
    expect(cachedJson.pending).toHaveLength(1);
    expect(puts.length).toBe(kvWritesAfterFirst);
  });

  it('requires Turnstile to be configured (503) and rejects bad tokens (403)', async () => {
    const db = makeD1();
    installTurnstileMock();
    const noSecretEnv = makeEnv(db, undefined, { TURNSTILE_SECRET: undefined });
    const unavailable = await submit(noSecretEnv);
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error).toBe('turnstile_unavailable');

    const env = makeEnv(db);
    const bad = await submit(env, makeSubmissionBody({ turnstileToken: 'wrong-token' }));
    expect(bad.status).toBe(403);
    expect(bad.json.error).toBe('turnstile_failed');

    const missing = await submit(env, makeSubmissionBody({ turnstileToken: '' }));
    expect(missing.status).toBe(403);
  });

  it('validates payload shape with field errors', async () => {
    const db = makeD1();
    installTurnstileMock();
    const env = makeEnv(db);
    const missingTitle = await submit(env, makeSubmissionBody({ meta: { title: '   ' } }));
    expect(missingTitle.status).toBe(400);
    expect(missingTitle.json.error).toBe('invalid_submission');
    expect(missingTitle.json.fieldErrors['meta.title']).toBeTruthy();

    const unknownKey = await submit(env, makeSubmissionBody({ meta: { admin: true } }));
    expect(unknownKey.status).toBe(400);
    expect(unknownKey.json.fieldErrors['meta.admin']).toBeTruthy();

    const badBuild = await submit(env, makeSubmissionBody({ build: { party: [], specializationId: 'x' } }));
    expect(badBuild.status).toBe(400);
    expect(badBuild.json.fieldErrors['build.party']).toBeTruthy();

    const badTags = await submit(env, makeSubmissionBody({ meta: { tags: 'tanky' } }));
    expect(badTags.status).toBe(400);
    expect(badTags.json.fieldErrors['meta.tags']).toBeTruthy();

    const missingBuild = await submit(env, { meta: makeMeta(), turnstileToken: 'valid-token' });
    expect(missingBuild.status).toBe(400);
    expect(missingBuild.json.fieldErrors.build).toBeTruthy();

    const malformed = await handleRequest(
      req('/v1/atlas/submissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
        body: '{not-json',
      }),
      env,
    );
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as any).error).toBe('invalid_json');
  });

  it('accepts builds with Siralim rule blockers/warnings for reviewer triage and stores the full build intact', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();

    const overCapacityGems = Array.from({ length: 10 }, (_, i) => ({
      spellId: `spell_unknown_${i}`,
      tier: 99,
      propertyIds: ['property_unknown', 'property_unknown', null],
    }));
    const slot = (overrides: Record<string, unknown> = {}) => ({
      id: 'slot_1',
      creatureId: null,
      fusionId: null,
      artifact: {
        typeId: null,
        tier: 1,
        extraUpgrade: false,
        statSlots: [null, null, null],
        trickSlots: [null, null],
        spellSlotId: null,
      },
      artifactTraitId: null,
      nether: {
        enabled: false,
        rarity: 0,
        traitIds: [null, null, null],
        spellIds: [null, null, null],
        extraGemSlots: 0,
        note: '',
      },
      gems: [],
      notes: '',
      ...overrides,
    });
    const blockedBuild = makeBuild({
      id: 'build_blocked',
      name: 'Blocked Animatus Stack',
      specializationId: 'spec:animatus',
      party: [
        // Duplicate signature creature (Animatus primary twice + once as fusion partner)
        // and a slot with far more gems than any legal capacity.
        slot({ id: 'slot_1', creatureId: 'creature_animatus', gems: overCapacityGems }),
        slot({ id: 'slot_2', creatureId: 'creature_animatus', fusionId: 'creature_missing_partner' }),
        // Orphan fusion partner (no primary creature) and an invalid fusion id.
        slot({ id: 'slot_3', fusionId: 'creature_animatus' }),
        slot({ id: 'slot_4', creatureId: 'creature_test', fusionId: 'creature_test' }),
        // Unknown artifact/trait/material ids and out-of-range artifact tier.
        slot({
          id: 'slot_5',
          creatureId: 'creature_test',
          artifact: {
            typeId: 'artifact_unknown',
            tier: 99,
            extraUpgrade: true,
            statSlots: ['material_unknown', null, null],
            trickSlots: ['trick_unknown', null],
            spellSlotId: 'spell_unknown',
          },
          artifactTraitId: 'trait_unknown',
        }),
        slot({ id: 'slot_6' }),
      ],
      perkRanks: { perk_unknown: 99 },
      anointments: ['perk_unknown', 'perk_unknown'],
      relics: [
        { id: 'relic_1', relicId: 'relic_unknown', bearer: 5, rank: 500 },
        { id: 'relic_2', relicId: 'relic_unknown', bearer: 5, rank: 1 },
      ],
    });

    const created = await submit(
      env,
      makeSubmissionBody({ build: blockedBuild, meta: { title: 'Blocked Animatus Stack' } }),
    );
    expect(created.status).toBe(201);
    expect(created.json.ok).toBe(true);
    expect(created.json.submission.status).toBe('pending');
    expect(created.json.submission.build).toEqual(blockedBuild);

    // Stored pending in D1 with the full rule-invalid build intact (nothing stripped).
    const row: any = db.raw
      .prepare('SELECT status, held, build_json FROM submissions WHERE id = ?')
      .get(created.json.submission.id);
    expect(row.status).toBe('pending');
    expect(Number(row.held)).toBe(0);
    expect(JSON.parse(row.build_json)).toEqual(blockedBuild);

    // Admin detail exposes the full blocked build for reviewer triage.
    const adminRes = await handleRequest(
      req(`/v1/admin/submissions/${created.json.submission.id}`, { headers: adminHeaders() }),
      env,
    );
    expect(adminRes.status).toBe(200);
    const admin: any = await adminRes.json();
    expect(admin.submission.status).toBe('pending');
    expect(admin.submission.build).toEqual(blockedBuild);

    // Duplicate protection still applies to rule-blocked builds.
    const duplicate = await submit(
      env,
      makeSubmissionBody({ build: blockedBuild, meta: { title: 'Blocked Animatus Stack Copy' } }),
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.json).toMatchObject({ ok: false, error: 'duplicate_submission' });
  });

  it('accepts a no-spec build (specializationId: null) while still rejecting malformed specializationId values', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();

    const noSpecBuild = makeBuild({
      id: 'build_no_spec',
      specializationId: null,
      party: [
        {
          id: 'slot_1',
          creatureId: 'creature_test',
          fusionId: null,
          notes: '',
          nether: { enabled: false, note: '' },
        },
      ],
    });
    const created = await submit(
      env,
      makeSubmissionBody({ build: noSpecBuild, meta: { title: 'No Spec Build' } }),
    );
    expect(created.status).toBe(201);
    expect(created.json.submission.status).toBe('pending');
    expect(created.json.submission.build.specializationId).toBeNull();

    const wrongType = await submit(
      env,
      makeSubmissionBody({ build: makeVariantBuild('bad_spec', { specializationId: 42 }) }),
    );
    expect(wrongType.status).toBe(400);
    expect(wrongType.json.fieldErrors['build.specializationId']).toBeTruthy();

    const { specializationId: _omitted, ...missingKeyBuild } = makeVariantBuild('missing_spec');
    const missingKey = await submit(env, makeSubmissionBody({ build: missingKeyBuild }));
    expect(missingKey.status).toBe(400);
    expect(missingKey.json.fieldErrors['build.specializationId']).toBeTruthy();

    const overlong = await submit(
      env,
      makeSubmissionBody({
        build: makeVariantBuild('long_spec', { specializationId: 's'.repeat(121) }),
      }),
    );
    expect(overlong.status).toBe(400);
    expect(overlong.json.fieldErrors['build.specializationId']).toBeTruthy();
  });

  it('rejects excessive links with a generic 422 and holds suspicious content as in_review with admin-visible reason codes', async () => {
    const db = makeD1();
    installTurnstileMock();
    const env = makeEnv(db);

    const rejected = await submit(
      env,
      makeSubmissionBody({
        build: makeBuild({ id: 'build_links' }),
        meta: {
          title: 'Link Spam Build',
          strategy:
            `${CLEAN_STRATEGY} https://one.example.com https://two.example.com https://three.example.com ` +
            'https://four.example.com https://five.example.com https://six.example.com',
        },
      }),
    );
    expect(rejected.status).toBe(422);
    expect(rejected.json).toMatchObject({ ok: false, error: 'content_rejected' });
    expect(JSON.stringify(rejected.json)).not.toContain('example.com');
    expect(JSON.stringify(rejected.json)).not.toContain('excessive_links');
    // Nothing was stored for a rejected submission.
    const pendingAfterReject = await handleRequest(req('/v1/atlas/pending'), env);
    const pendingJson: any = await pendingAfterReject.json();
    expect(pendingJson.pending).toHaveLength(0);

    const held = await submit(
      env,
      makeSubmissionBody({
        build: makeBuild({ id: 'build_hold' }),
        meta: {
          title: 'Held Build',
          strategy: `${CLEAN_STRATEGY} See https://example.com/guide for details.`,
        },
      }),
    );
    expect(held.status).toBe(201);
    expect(held.json.submission.status).toBe('in_review');

    // Public pending feed exposes status only, never the reason codes or held flag.
    const pendingRes = await handleRequest(req('/v1/atlas/pending'), env);
    const pending: any = await pendingRes.json();
    expect(pending.pending).toHaveLength(1);
    expect(pending.pending[0].status).toBe('in_review');
    expect(JSON.stringify(pending.pending[0])).not.toContain('links_present');
    expect(pending.pending[0]).not.toHaveProperty('held');
    expect(pending.pending[0]).not.toHaveProperty('filterReasonCodes');

    // Admin queue/detail sees the hold and reason codes.
    const queueRes = await handleRequest(
      req('/v1/admin/queue?status=held', { headers: adminHeaders() }),
      env,
    );
    expect(queueRes.status).toBe(200);
    const queue: any = await queueRes.json();
    expect(queue.submissions).toHaveLength(1);
    expect(queue.submissions[0].held).toBe(true);
    expect(queue.submissions[0].filterReasonCodes).toContain('links_present');

    const inReviewRes = await handleRequest(
      req('/v1/admin/queue?status=in_review', { headers: adminHeaders() }),
      env,
    );
    const inReview: any = await inReviewRes.json();
    expect(inReview.submissions).toHaveLength(1);
  });

  it('records revision history when superseding an approved submission', async () => {
    const db = makeD1();
    installTurnstileMock();
    const env = makeEnv(db);
    const first = await submit(env, makeSubmissionBody({ build: makeBuild({ id: 'b1' }) }));
    const firstId = first.json.submission.id;
    const patchRes = await handleRequest(
      jsonReq(`/v1/admin/submissions/${firstId}`, 'PATCH', {
        status: 'approved',
        slug: 'cleric-wall',
        reviewer: 'Tester',
      }, adminHeaders()),
      env,
    );
    expect(patchRes.status).toBe(200);

    const second = await submit(
      env,
      makeSubmissionBody({
        build: makeVariantBuild('b2', { id: 'b2', name: 'Revised Build' }),
        meta: { title: 'Cleric Wall Revised', supersedes: 'cleric-wall' },
      }),
    );
    expect(second.status).toBe(201);
    expect(second.json.submission.revision).toBe(2);
    expect(second.json.submission.supersedes).toBe('cleric-wall');
    expect(second.json.submission.revisionHistory).toHaveLength(1);
    expect(second.json.submission.revisionHistory[0]).toMatchObject({
      revision: 1,
      submissionId: firstId,
    });
  });
});

describe('anonymous ballots, reactions and vote summaries', () => {
  it('issues a signed ballot after Turnstile, upserts one ballot per submission, supports reactions and returns ballot state', async () => {
    const db = makeD1();
    const { kv } = makeKv();
    const env = makeEnv(db, kv);
    const { calls } = installTurnstileMock();
    const created = await submit(env);
    const id = created.json.submission.id;
    expect(calls.length).toBe(1);

    // First ballot requires Turnstile; missing Turnstile secret => 503.
    const noSecret = await castVote(
      makeEnv(db, kv, { TURNSTILE_SECRET: undefined }),
      id,
      { vote: 'up', turnstileToken: 'valid-token' },
    );
    expect(noSecret.status).toBe(503);
    const badTurnstile = await castVote(env, id, { vote: 'up', turnstileToken: 'bad' });
    expect(badTurnstile.status).toBe(403);

    const first = await castVote(env, id, { vote: 'up', turnstileToken: 'valid-token' });
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    const token = first.json.ballotToken as string;
    expect(typeof token).toBe('string');
    expect(first.json.votes).toMatchObject({ up: 1, down: 0, net: 1, total: 1 });
    expect(first.json.ballot).toEqual({ vote: 'up', reaction: null });
    const callsAfterFirst = calls.length;
    expect(callsAfterFirst).toBe(3); // submit + bad token + valid first ballot

    // Changing vote with the ballot token needs no Turnstile and keeps one ballot.
    const changed = await castVote(env, id, { vote: 'down', ballotToken: token });
    expect(changed.status).toBe(200);
    expect(changed.json.votes).toMatchObject({ up: 0, down: 1, net: -1, total: 1 });
    expect(changed.json.ballot).toEqual({ vote: 'down', reaction: null });
    expect(calls.length).toBe(callsAfterFirst);

    // Same ballot adds a reaction (still no Turnstile).
    const reacted = await castVote(env, id, { reaction: 'heart', ballotToken: token });
    expect(reacted.status).toBe(200);
    expect(reacted.json.votes).toMatchObject({ up: 0, down: 1, heart: 1, total: 2, net: -1 });
    expect(reacted.json.votes.reactions.heart).toBe(1);
    expect(reacted.json.ballot).toEqual({ vote: 'down', reaction: 'heart' });

    // Dedicated reaction endpoint removes reaction while preserving vote.
    const reactionRemoved = await castVote(env, id, { reaction: null, ballotToken: token }, '203.0.113.10', 'reaction');
    expect(reactionRemoved.status).toBe(200);
    expect(reactionRemoved.json.ballot).toEqual({ vote: 'down', reaction: null });
    expect(reactionRemoved.json.votes.heart).toBe(0);

    // Removing the vote leaves zero counts; no duplicate ballot rows.
    const removed = await castVote(env, id, { vote: null, ballotToken: token });
    expect(removed.status).toBe(200);
    expect(removed.json.votes).toMatchObject({ up: 0, down: 0, net: 0, total: 0 });
    expect(removed.json.ballot).toEqual({ vote: null, reaction: null });
    const voteRows = db.raw.prepare('SELECT COUNT(*) AS c FROM votes').get() as { c: number };
    expect(Number(voteRows.c)).toBe(0);

    // Invalid ballot token => 401; invalid vote => 400.
    expect((await castVote(env, id, { vote: 'up', ballotToken: 'v1.bad.bad' })).status).toBe(401);
    expect((await castVote(env, id, { vote: 'sideways', ballotToken: token })).status).toBe(400);

    // Nobody can cast a second ballot with the same token on another submission (it's one ballot identity).
    const secondSub = await submit(
      env,
      makeSubmissionBody({ build: makeVariantBuild('second', { id: 'build_second', name: 'Second Build' }) }),
    );
    const id2 = secondSub.json.submission.id;
    await castVote(env, id, { vote: 'up', ballotToken: token });
    const both = await castVote(env, id2, { vote: 'up', ballotToken: token });
    expect(both.status).toBe(200);
    expect(both.json.votes).toMatchObject({ up: 1, net: 1 });
  });

  it('serves vote summaries by ids, single submission and with the ballot own vote when token is sent', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const created = await submit(env);
    const id = created.json.submission.id;
    const first = await castVote(env, id, { vote: 'up', turnstileToken: 'valid-token' });
    const token = first.json.ballotToken as string;
    // Another ballot adds a down vote and a rocket reaction.
    const second = await castVote(env, id, { vote: 'down', turnstileToken: 'valid-token' }, '203.0.113.11');
    expect(second.status).toBe(200);
    const token2 = second.json.ballotToken as string;
    expect(token2).not.toBe(token);
    await castVote(env, id, { reaction: 'rocket', ballotToken: token2 }, '203.0.113.11');

    const res = await handleRequest(req(`/v1/atlas/votes?ids=${id}`), env);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.ok).toBe(true);
    const entry = body.votes[id] as VoteSummaryEntry;
    expect(entry).toMatchObject({ up: 1, down: 1, net: 0, rocket: 1, total: 3 });
    expect(entry).not.toHaveProperty('ballot');

    const withToken = await handleRequest(
      req(`/v1/atlas/votes?ids=${id}&ballotToken=${encodeURIComponent(token)}`),
      env,
    );
    const withTokenBody: any = await withToken.json();
    expect(withTokenBody.votes[id].ballot).toEqual({ vote: 'up', reaction: null });

    const single = await handleRequest(
      req(`/v1/atlas/submissions/${id}/votes?ballotToken=${encodeURIComponent(token2)}`),
      env,
    );
    expect(single.status).toBe(200);
    const singleBody: any = await single.json();
    expect(singleBody.votes).toMatchObject({ up: 1, down: 1, rocket: 1 });
    expect(singleBody.ballot).toEqual({ vote: 'down', reaction: 'rocket' });

    const summary = await handleRequest(
      req(`/v1/atlas/votes/summary?ids=${id}`, { headers: { 'X-Ballot-Token': token } }),
      env,
    );
    const summaryBody: any = await summary.json();
    expect(summaryBody.votes[id].ballot).toEqual({ vote: 'up', reaction: null });

    // Unknown id in batch returns zero entry with not_found error.
    const missing = await handleRequest(req('/v1/atlas/votes/status_x?ids=sub_missing'), env);
    expect(missing.status).toBe(400); // invalid ids shape? no: path does not match ids handler
    const missingIds = await handleRequest(req('/v1/atlas/votes?ids=sub_missing,nope'), env);
    const missingBody: any = await missingIds.json();
    expect(missingBody.votes.sub_missing).toMatchObject({ total: 0, net: 0, error: 'not_found' });

    // Vote on missing/declined submissions is rejected.
    const missingVote = await castVote(env, 'sub_doesnotexist', {
      vote: 'up',
      ballotToken: token,
    });
    expect(missingVote.status).toBe(404);
  });

  it('rejects votes for declined submissions', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const created = await submit(env);
    const id = created.json.submission.id;
    await handleRequest(
      jsonReq(`/v1/admin/submissions/${id}`, 'PATCH', { status: 'declined', reviewer_note: 'No' }, adminHeaders()),
      env,
    );
    const vote = await castVote(env, id, { vote: 'up', turnstileToken: 'valid-token' });
    expect(vote.status).toBe(409);
    expect(vote.json.error).toBe('submission_not_votable');
  });
});

describe('admin API', () => {
  it('guards /v1/admin/* with constant-time ADMIN_TOKEN and returns 503 when unset', async () => {
    const db = makeD1();
    installTurnstileMock();
    const env = makeEnv(db);
    const created = await submit(env);
    const id = created.json.submission.id;

    expect((await handleRequest(req('/v1/admin/queue'), env)).status).toBe(401);
    expect(
      (await handleRequest(req('/v1/admin/queue', { headers: { Authorization: 'Bearer wrong' } }), env)).status,
    ).toBe(401);
    expect(
      (await handleRequest(req('/v1/admin/queue', { headers: { 'X-Admin-Token': ADMIN_TOKEN } }), env)).status,
    ).toBe(200);

    const noTokenEnv = makeEnv(db, undefined, { ADMIN_TOKEN: undefined });
    const unavailable = await handleRequest(
      req('/v1/admin/queue', { headers: adminHeaders() }),
      noTokenEnv,
    );
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).error).toBe('admin_unavailable');

    const detail = await handleRequest(
      req(`/v1/admin/submissions/${id}`, { headers: adminHeaders() }),
      env,
    );
    expect(detail.status).toBe(200);
    const detailJson: any = await detail.json();
    expect(detailJson.submission.id).toBe(id);
    expect(detailJson.submission.buildHash).toMatch(/^[a-f0-9]{64}$/);
    expect(detailJson.submission.filterReasonCodes).toEqual([]);
    expect(detailJson.submission.held).toBe(false);
  });

  it('lists queues, patches status/reviewer_note, deletes and rebuilds cache', async () => {
    const db = makeD1();
    const { kv, puts } = makeKv();
    const env = makeEnv(db, kv);
    installTurnstileMock();
    const created = await submit(env);
    const id = created.json.submission.id;

    const patch = await handleRequest(
      jsonReq(
        `/v1/admin/submissions/${id}`,
        'PATCH',
        {
          status: 'approved',
          reviewer_note: 'Tested at RD 60',
          reviewer: 'IrulanSB',
          slug: 'cleric-angel-wall',
          evidence: { kind: 'simulated', score: 80 },
        },
        adminHeaders(),
      ),
      env,
    );
    expect(patch.status).toBe(200);
    const patched: any = await patch.json();
    expect(patched.submission).toMatchObject({
      status: 'approved',
      reviewerNote: 'Tested at RD 60',
      reviewer: 'IrulanSB',
      slug: 'cleric-angel-wall',
    });
    expect(patched.submission.approvedAt).toBeTruthy();

    // Approved public feed includes the build + evidence + reviewer note, never reason codes.
    const feedRes = await handleRequest(req('/v1/atlas/submissions?status=approved'), env);
    expect(feedRes.status).toBe(200);
    const feed: any = await feedRes.json();
    expect(feed.ok).toBe(true);
    expect(feed.submissions).toHaveLength(1);
    const feedItem = feed.submissions[0];
    expect(feedItem).toMatchObject({
      id,
      status: 'approved',
      slug: 'cleric-angel-wall',
      reviewerNote: 'Tested at RD 60',
      publishedRevision: 1,
    });
    expect(feedItem.build.specializationId).toBe('spec:cleric');
    expect(feedItem.evidence).toEqual({ kind: 'simulated', score: 80 });
    expect(feedItem).not.toHaveProperty('filterReasonCodes');
    expect(feedItem).not.toHaveProperty('held');

    // Unknown status values are rejected by the public feed.
    const badFeed = await handleRequest(req('/v1/atlas/submissions?status=bogus'), env);
    expect(badFeed.status).toBe(400);
    expect((await badFeed.json()).error).toBe('invalid_status');

    // Public detail exposes reviewer feedback for approved builds.
    const pubDetail: any = await (
      await handleRequest(req(`/v1/atlas/submissions/${id}`), env)
    ).json();
    expect(pubDetail.submission.reviewerNote).toBe('Tested at RD 60');
    expect(pubDetail.submission.evidence).toEqual({ kind: 'simulated', score: 80 });

    // Admin queue filters
    const approvedQueue: any = await (
      await handleRequest(req('/v1/admin/queue?status=approved', { headers: adminHeaders() }), env)
    ).json();
    expect(approvedQueue.submissions).toHaveLength(1);
    expect(approvedQueue.counts).toMatchObject({ approved: 1, pending: 0, all: 1 });
    const pendingQueue: any = await (
      await handleRequest(req('/v1/admin/queue?status=pending', { headers: adminHeaders() }), env)
    ).json();
    expect(pendingQueue.submissions).toHaveLength(0);
    const allQueue: any = await (
      await handleRequest(req('/v1/admin/queue?status=all', { headers: adminHeaders() }), env)
    ).json();
    expect(allQueue.submissions).toHaveLength(1);
    expect(
      (await handleRequest(req('/v1/admin/queue?status=bogus', { headers: adminHeaders() }), env)).status,
    ).toBe(400);

    // Cache rebuild writes pending + approved caches.
    const beforeRebuild = puts.length;
    const rebuild = await handleRequest(
      req('/v1/admin/rebuild-cache', { method: 'POST', headers: adminHeaders() }),
      env,
    );
    expect(rebuild.status).toBe(200);
    const rebuildJson: any = await rebuild.json();
    expect(rebuildJson.ok).toBe(true);
    expect(rebuildJson.kvWrites).toBe(2);
    expect(puts.length).toBe(beforeRebuild + 2);
    expect(puts.map((p) => p.key)).toContain(SUBMISSIONS_PENDING_KV_KEY);
    expect(puts.map((p) => p.key)).toContain(SUBMISSIONS_APPROVED_KV_KEY);

    // Rebuild requires auth.
    expect(
      (await handleRequest(req('/v1/admin/rebuild-cache', { method: 'POST' }), env)).status,
    ).toBe(401);

    // Delete removes the submission and cascades votes/reactions.
    const del = await handleRequest(
      req(`/v1/admin/submissions/${id}`, { method: 'DELETE', headers: adminHeaders() }),
      env,
    );
    expect(del.status).toBe(200);
    expect((await del.json()).deleted).toBe(true);
    expect(
      (await handleRequest(req(`/v1/admin/submissions/${id}`, { headers: adminHeaders() }), env)).status,
    ).toBe(404);
    const feedAfterDelete: any = await (
      await handleRequest(req('/v1/atlas/submissions?status=approved'), env)
    ).json();
    expect(feedAfterDelete.submissions).toHaveLength(0);
  });

  it('merges duplicate submissions (votes/reactions deduped, source removed)', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const first = await submit(env, makeSubmissionBody({ build: makeBuild({ id: 'dup_a' }) }));
    const second = await submit(
      env,
      makeSubmissionBody({
        build: makeVariantBuild('dup_b', { id: 'dup_b', name: 'Second Build' }),
        meta: { title: 'Duplicate Build' },
      }),
    );
    const targetId = first.json.submission.id;
    const sourceId = second.json.submission.id;

    const v1 = await castVote(env, targetId, { vote: 'up', turnstileToken: 'valid-token' }, '203.0.113.20');
    const tokenA = v1.json.ballotToken as string;
    const v2 = await castVote(env, sourceId, { vote: 'up', turnstileToken: 'valid-token' }, '203.0.113.21');
    await castVote(env, sourceId, { reaction: 'heart', ballotToken: v2.json.ballotToken }, '203.0.113.21');
    // Same ballot voting on both should dedupe (target wins).
    await castVote(env, sourceId, { vote: 'down', ballotToken: tokenA }, '203.0.113.20');

    const merge = await handleRequest(
      jsonReq(`/v1/admin/submissions/${sourceId}/merge`, 'POST', { targetId }, adminHeaders()),
      env,
    );
    expect(merge.status).toBe(200);
    const merged: any = await merge.json();
    expect(merged.ok).toBe(true);
    expect(merged.merged).toEqual({ sourceId, targetId });
    expect(merged.target.votes).toMatchObject({ up: 2, down: 0, heart: 1 });

    const sourceGone = await handleRequest(
      req(`/v1/admin/submissions/${sourceId}`, { headers: adminHeaders() }),
      env,
    );
    expect(sourceGone.status).toBe(404);
    const sourceVotes: any = db.raw.prepare('SELECT COUNT(*) AS c FROM votes WHERE submission_id = ?').get(sourceId);
    expect(Number(sourceVotes.c)).toBe(0);
    const targetVotes: any = db.raw.prepare('SELECT COUNT(*) AS c FROM votes WHERE submission_id = ?').get(targetId);
    expect(Number(targetVotes.c)).toBe(2);

    // Also accepts the alternate form: path is target, body names duplicate source.
    const third = await submit(
      env,
      makeSubmissionBody({
        build: makeVariantBuild('dup_c', { id: 'dup_c', name: 'Third Build' }),
        meta: { title: 'Third Build' },
      }),
    );
    const thirdId = third.json.submission.id;
    const merge2 = await handleRequest(
      jsonReq(`/v1/admin/submissions/${targetId}/merge`, 'POST', { sourceId: thirdId }, adminHeaders()),
      env,
    );
    expect(merge2.status).toBe(200);
    expect((await merge2.json()).merged).toEqual({ sourceId: thirdId, targetId });

    expect(
      (await handleRequest(
        jsonReq(`/v1/admin/submissions/${targetId}/merge`, 'POST', { targetId }, adminHeaders()),
        env,
      )).status,
    ).toBe(400);
  });

  it('approving publishes live with generated unique slugs, title tweak, cache invalidation and truthful status feeds', async () => {
    const db = makeD1();
    const { kv, puts, deletes } = makeKv();
    const env = makeEnv(db, kv);
    installTurnstileMock();
    const a = await submit(env, makeSubmissionBody({ build: makeBuild({ id: 'pub_a' }) }));
    const b = await submit(env, makeSubmissionBody({ build: makeVariantBuild('pub_b', { id: 'pub_b' }) }));
    const c = await submit(env, makeSubmissionBody({ build: makeVariantBuild('pub_c', { id: 'pub_c' }) }));
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    const idA = a.json.submission.id as string;
    const idB = b.json.submission.id as string;
    const idC = c.json.submission.id as string;

    // Prime both public list caches before mutating.
    const pendingPrime: any = await (await handleRequest(req('/v1/atlas/pending'), env)).json();
    expect(pendingPrime.pending).toHaveLength(3);
    const approvedPrime: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(approvedPrime.submissions).toHaveLength(0);

    // Approve A with a title tweak; the slug is generated from the tweaked title.
    const patchA = await handleRequest(
      jsonReq(`/v1/admin/submissions/${idA}`, 'PATCH', {
        status: 'approved',
        title: 'Cleric Angel Wall Deluxe',
        reviewer: 'Owner',
        reviewer_note: 'Looks great',
      }, adminHeaders()),
      env,
    );
    expect(patchA.status).toBe(200);
    const patchedA: any = await patchA.json();
    expect(patchedA.published).toBe(true);
    expect(patchedA.submission).toMatchObject({
      status: 'approved',
      title: 'Cleric Angel Wall Deluxe',
      slug: 'cleric-angel-wall-deluxe',
      held: false,
      reviewer: 'Owner',
    });
    expect(patchedA.submission.approvedAt).toBeTruthy();
    expect(deletes).toContain(SUBMISSIONS_APPROVED_KV_KEY);
    expect(deletes).toContain(SUBMISSIONS_PENDING_KV_KEY);

    // Approve B (same original title) -> base slug; C -> unique -2 suffix.
    const patchB: any = await (await handleRequest(
      jsonReq(`/v1/admin/submissions/${idB}`, 'PATCH', { status: 'approved' }, adminHeaders()),
      env,
    )).json();
    expect(patchB.submission.slug).toBe('cleric-angel-wall');
    const patchC: any = await (await handleRequest(
      jsonReq(`/v1/admin/submissions/${idC}`, 'PATCH', { status: 'approved' }, adminHeaders()),
      env,
    )).json();
    expect(patchC.submission.slug).toBe('cleric-angel-wall-2');

    // Explicit slug conflicts are rejected and do not mutate the row.
    const conflict = await handleRequest(
      jsonReq(`/v1/admin/submissions/${idC}`, 'PATCH', { slug: 'cleric-angel-wall' }, adminHeaders()),
      env,
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).fieldErrors.slug).toBeTruthy();

    // Approved feed sees A/B/C immediately with slug + build, never pending rows.
    const feed: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feed.status).toBe('approved');
    expect(feed.submissions.map((s: any) => s.slug).sort()).toEqual([
      'cleric-angel-wall',
      'cleric-angel-wall-2',
      'cleric-angel-wall-deluxe',
    ]);
    const feedA = feed.submissions.find((s: any) => s.id === idA);
    expect(feedA.title).toBe('Cleric Angel Wall Deluxe');
    expect(feedA.build.specializationId).toBe('spec:cleric');
    expect(feedA).not.toHaveProperty('filterReasonCodes');
    expect(feedA).not.toHaveProperty('held');
    expect(puts.some((p) => p.key === SUBMISSIONS_APPROVED_KV_KEY)).toBe(true);

    // Declining requires a reviewer note; then the row leaves pending/approved feeds.
    const noNote = await handleRequest(
      jsonReq(`/v1/admin/submissions/${idB}`, 'PATCH', { status: 'declined' }, adminHeaders()),
      env,
    );
    expect(noNote.status).toBe(400);
    expect((await noNote.json()).fieldErrors.reviewer_note).toBeTruthy();
    const declined = await handleRequest(
      jsonReq(`/v1/admin/submissions/${idB}`, 'PATCH', {
        status: 'declined',
        reviewer_note: 'Not legal yet',
      }, adminHeaders()),
      env,
    );
    expect(declined.status).toBe(200);
    const declinedJson: any = await declined.json();
    expect(declinedJson.submission).toMatchObject({ status: 'declined', held: false, reviewerNote: 'Not legal yet' });
    expect(declinedJson.submission.approvedAt ?? null).toBeNull();

    const pendingAfter: any = await (await handleRequest(req('/v1/atlas/pending'), env)).json();
    expect(pendingAfter.pending).toHaveLength(0);
    const inReviewFeed: any = await (await handleRequest(req('/v1/atlas/submissions?status=in_review'), env)).json();
    expect(inReviewFeed.status).toBe('in_review');
    expect(inReviewFeed.submissions).toHaveLength(0);
    const approvedAfter: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(approvedAfter.submissions.map((s: any) => s.id)).not.toContain(idB);
    const declinedFeed: any = await (await handleRequest(req('/v1/atlas/submissions?status=declined'), env)).json();
    expect(declinedFeed.status).toBe('declined');
    expect(declinedFeed.submissions.map((s: any) => s.id)).toEqual([idB]);
    expect(declinedFeed.submissions[0].reviewerNote).toBe('Not legal yet');
    expect(declinedFeed.submissions[0]).not.toHaveProperty('filterReasonCodes');
    expect(declinedFeed.submissions[0]).not.toHaveProperty('build');
    expect(declinedFeed.submissions[0].preview.party).toHaveLength(6);
    const needsChangesFeed: any = await (await handleRequest(req('/v1/atlas/submissions?status=needs_changes'), env)).json();
    expect(needsChangesFeed.status).toBe('needs_changes');
    expect(needsChangesFeed.submissions).toHaveLength(0);

    // Owner queue: review filter excludes declined; declined filter includes it; counts are truthful.
    const reviewQueue: any = await (await handleRequest(req('/v1/admin/queue?status=review', { headers: adminHeaders() }), env)).json();
    expect(reviewQueue.submissions).toHaveLength(0);
    expect(reviewQueue.counts.review).toBe(0);
    const declinedQueue: any = await (await handleRequest(req('/v1/admin/queue?status=declined', { headers: adminHeaders() }), env)).json();
    expect(declinedQueue.submissions.map((s: any) => s.id)).toEqual([idB]);
    expect(declinedQueue.counts).toMatchObject({
      pending: 0,
      in_review: 0,
      review: 0,
      approved: 2,
      declined: 1,
      all: 3,
    });
    // Queue rows carry a bounded preview for cards (no full build).
    expect(declinedQueue.submissions[0].preview.party).toHaveLength(6);
    expect(declinedQueue.submissions[0]).not.toHaveProperty('build');
  });

  it('publishes a revision onto the superseded slug and keeps the public approved feed deduped', async () => {
    const db = makeD1();
    const { kv } = makeKv();
    const env = makeEnv(db, kv);
    installTurnstileMock();
    const base = await submit(env, makeSubmissionBody({ build: makeBuild({ id: 'rev_base' }) }));
    const baseId = base.json.submission.id as string;
    const approveBase: any = await (await handleRequest(
      jsonReq(`/v1/admin/submissions/${baseId}`, 'PATCH', { status: 'approved' }, adminHeaders()),
      env,
    )).json();
    expect(approveBase.submission.slug).toBe('cleric-angel-wall');

    const revision = await submit(
      env,
      makeSubmissionBody({
        build: makeVariantBuild('rev2', { id: 'rev_2', name: 'Revised Build' }),
        meta: { title: 'Cleric Angel Wall Revised', supersedes: 'cleric-angel-wall' },
      }),
    );
    expect(revision.status).toBe(201);
    expect(revision.json.submission.revision).toBe(2);
    const revId = revision.json.submission.id as string;
    const approveRev: any = await (await handleRequest(
      jsonReq(`/v1/admin/submissions/${revId}`, 'PATCH', { status: 'approved' }, adminHeaders()),
      env,
    )).json();
    expect(approveRev.submission.slug).toBe('cleric-angel-wall');
    expect(approveRev.submission.revisionNumber).toBe(2);

    const feed: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feed.submissions).toHaveLength(1);
    expect(feed.submissions[0].id).toBe(revId);
    expect(feed.submissions[0].publishedRevision).toBe(2);
    const bySlug: any = await (await handleRequest(req('/v1/atlas/submissions/cleric-angel-wall'), env)).json();
    expect(bySlug.submission.id).toBe(revId);
    // Owner history retains both approved rows.
    const queue: any = await (await handleRequest(req('/v1/admin/queue?status=approved', { headers: adminHeaders() }), env)).json();
    expect(queue.counts.approved).toBe(2);
  });

  it('rate limits failed admin auth per IP without leaking tokens or blocking valid credentials', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const ip = '198.51.100.7';
    let last: Response | null = null;
    for (let i = 0; i < 21; i += 1) {
      last = await handleRequest(
        req('/v1/admin/queue', { headers: { Authorization: 'Bearer wrong-token', 'CF-Connecting-IP': ip } }),
        env,
      );
      if (i < 20) expect(last.status).toBe(401);
    }
    expect(last!.status).toBe(429);
    expect(last!.headers.get('retry-after')).toBeTruthy();
    const body: any = await last!.json();
    expect(body.error).toBe('rate_limited');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('wrong-token');
    expect(serialized).not.toContain(ADMIN_TOKEN);
    const rawKeys: any = db.raw.prepare('SELECT bucket_key FROM rate_limits').all();
    expect(JSON.stringify(rawKeys)).not.toContain(ip);

    // Same IP with the real token still works; another IP is not blocked.
    const ok = await handleRequest(
      req('/v1/admin/queue', { headers: { ...adminHeaders(), 'CF-Connecting-IP': ip } }),
      env,
    );
    expect(ok.status).toBe(200);
    const otherIp = await handleRequest(
      req('/v1/admin/queue', { headers: { 'X-Admin-Token': ADMIN_TOKEN, 'CF-Connecting-IP': '198.51.100.8' } }),
      env,
    );
    expect(otherIp.status).toBe(200);
  });

  it('allows CORS for the Pages and local dev origins on admin preflight and responses', async () => {
    const db = makeD1();
    const env = makeEnv(db, undefined, {
      ALLOWED_ORIGIN: 'https://irulansb.github.io,http://localhost:5173,http://127.0.0.1:5173',
    });
    for (const origin of ['https://irulansb.github.io', 'http://localhost:5173', 'http://127.0.0.1:5173']) {
      const pre = await handleRequest(
        req('/v1/admin/queue', {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'PATCH',
            'Access-Control-Request-Headers': 'authorization,content-type',
          },
        }),
        env,
      );
      expect(pre.status).toBe(204);
      expect(pre.headers.get('access-control-allow-origin')).toBe(origin);
      expect(pre.headers.get('access-control-allow-headers')).toContain('Authorization');
      expect(pre.headers.get('access-control-allow-headers')).toContain('Content-Type');
      expect(pre.headers.get('access-control-allow-methods')).toContain('PATCH');
      expect(pre.headers.get('access-control-allow-methods')).toContain('DELETE');
      expect(pre.headers.get('vary')).toBe('Origin');
    }
    const evil = await handleRequest(
      req('/v1/admin/queue', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }),
      env,
    );
    expect(evil.status).toBe(204);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    const denied = await handleRequest(
      req('/v1/admin/queue', { headers: { Origin: 'https://irulansb.github.io' } }),
      env,
    );
    expect(denied.status).toBe(401);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(denied.headers.get('access-control-allow-origin')).toBe('https://irulansb.github.io');
  });

  it('rate limits repeated submissions per IP and records counters in D1', async () => {
    const db = makeD1();
    installTurnstileMock();
    const env = makeEnv(db);
    let lastStatus = 0;
    let lastJson: any = null;
    for (let i = 0; i < 11; i += 1) {
      const res = await submit(
        env,
        makeSubmissionBody({
          build: makeVariantBuild(`rate_${i}`, { id: `build_rate_${i}`, name: `Rate Build ${i}` }),
          meta: { title: `Rate Build ${i}` },
        }),
      );
      lastStatus = res.status;
      lastJson = res.json;
      if (i < 10) expect(res.status).toBe(201);
    }
    expect(lastStatus).toBe(429);
    expect(lastJson.error).toBe('rate_limited');
    const rows: any = db.raw.prepare('SELECT COUNT(*) AS c FROM rate_limits').get();
    expect(Number(rows.c)).toBeGreaterThan(0);
    // Rate limit keys never store the raw IP address.
    const keys: any[] = db.raw.prepare('SELECT bucket_key FROM rate_limits').all();
    expect(JSON.stringify(keys)).not.toContain('203.0.113.10');
  });
});

describe('health/root in v4 mode', () => {
  it('exposes Turnstile site key/config and Atlas endpoints when configured', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const health: any = await (await handleRequest(req('/health'), env)).json();
    expect(health).toMatchObject({
      ok: true,
      service: 'iru-api',
      atlasDb: true,
      turnstileRequired: true,
      turnstileSiteKey: 'test-site-key',
    });
    const root: any = await (await handleRequest(req('/'), env)).json();
    expect(root.endpoints.atlasSubmissionCreate).toBe('POST /v1/atlas/submissions');
    expect(root.endpoints.atlasAdmin).toBe('/v1/admin/*');
  });

  it('returns 503 for D1 endpoints when ATLAS_DB is not bound', async () => {
    const env: Env = {
      GITHUB_OWNER: 'IrulanSB',
      ATLAS_REPO: 'siralim-atlas',
      FE_REPO: 'FE-Field-Guide',
      ALLOWED_ORIGIN: '*',
      TURNSTILE_SECRET: 'secret',
    };
    expect((await handleRequest(req('/v1/atlas/submissions'), env)).status).toBe(503);
    expect((await handleRequest(jsonReq('/v1/atlas/submissions', 'POST', {}), env)).status).toBe(503);
    expect((await handleRequest(req('/v1/admin/queue'), env)).status).toBe(503);
  });
});
