import { describe, expect, it } from 'vitest';
import {
  ATLAS_PENDING_KEY,
  ATLAS_VOTES_KEY,
  DEFAULT_ALLOWED_REPOS,
  GITHUB_API_VERSION,
  GITHUB_USER_AGENT,
  ISSUE_BODY_EXCERPT_MAX,
  KV_RETENTION_SECONDS,
  PREVIEW_LIMITS,
  RELEASE_BODY_EXCERPT_MAX,
  SITE_HITS_KEY,
  SITE_SUMMARY_KEY,
  SUBMISSION_FORMAT,
  buildPendingPreview,
  buildRepoIssue,
  buildRepoIssueDetail,
  buildSharedUrl,
  canonicalizeRepoIssuesQuery,
  corsHeaders,
  createVoteEntry,
  emptyVotesDocument,
  extractIssueNumber,
  extractIssueNumberFromUrl,
  extractPacket,
  githubHeaders,
  hashQuery,
  isFreshTimestamp,
  isValidRepoName,
  jsonResponse,
  normalizeLabelNames,
  normalizeReactionCounts,
  normalizeRelease,
  normalizeRepoIssueBase,
  normalizeSiteUrl,
  parseAllowedRepos,
  parseCacheTtlSeconds,
  parseIssueNumbers,
  parseIssueNumber,
  parseIssueUrl,
  parseLabelsParam,
  parseLimitParam,
  parseNextLink,
  parsePendingPacket,
  parseReleaseSummary,
  parseReleasesCacheDocument,
  parseRepoIssue,
  parseRepoIssueCacheDocument,
  parseRepoIssueDetail,
  parseRepoIssuesCacheDocument,
  parseRepoIssuesQuery,
  parseRepoRelease,
  parseRepoSlug,
  parseSharedBuildCandidates,
  parseSiteHitsDocument,
  parseStoredVoteRecord,
  parseTopVotedBuild,
  parseVotesCacheDocument,
  pickLatestRelease,
  preflightResponse,
  releaseSummary,
  repoIssueKey,
  repoIssuesKey,
  repoReleasesKey,
  resolveAllowedRepo,
  resolveCorsOrigin,
  selectTopVotedBuild,
  sortRepoIssueBases,
  sortRepoIssues,
  storedVoteRecordFromCounts,
  utcDayFrom,
  validateHitRequestBody,
  type VoteCounts,
} from './core';

function makePacket() {
  return {
    format: SUBMISSION_FORMAT,
    formatVersion: 2 as const,
    submissionId: 'sub_abc123def456',
    submittedAt: '2026-12-20T12:34:56.000Z',
    content: {
      title: 'Cleric Angel Wall',
      credit: 'Test Player',
      stage: 'story',
      rd: 60,
      tags: ['beginner-friendly', 'tanky'],
      summary: 'A sturdy wall of angels that keeps the party alive.',
      strategy:
        'Open with the wall, keep shields up every turn, then grind bosses down safely with sustained damage.',
      turnOrder: 'Turn 1: shield the healer, then buff, then grind.',
      macros: 'Repeat shields each turn.',
      statPriorities: 'Health and defense first.',
      matchups: 'Good against single-target bosses.',
      weakness: 'Slow against spread damage.',
      whenToUse: 'Story era pushing.',
      gate: 'Unlock Cleric.',
      mandatory: 'Cleric Angel.',
      anointNotes: 'Take defensive anointments.',
      relicNotes: 'Give the relic to slot 1.',
      changelog: 'Initial version.',
      contentWarnings: ['Mild grind'],
      experimental: false,
      plannerUrl: 'https://berated-bert.github.io/siralim-planner/#/x',
      build: {
        id: 'build_submission',
        name: 'Cleric Angel Wall Build',
        notes: 'SECRET_BUILD_NOTES_SHOULD_NOT_LEAK',
        specializationId: 'spec:cleric',
        specName: 'Cleric',
        dataVersion: '2026-12-19',
        party: [
          {
            id: 'slot_1',
            creatureId: 'creature:angel',
            fusionId: 'creature:guardian',
            notes: 'SLOT_NOTE_SECRET',
            artifact: { typeId: 'staff', tier: 25, notes: 'ARTIFACT_SECRET' },
            nether: { enabled: false, note: 'NETHER_SECRET' },
            gems: [{ spellId: 'spell:x', tier: 5, propertyIds: [null, null, null] }],
          },
          {
            id: 'slot_2',
            creatureId: 'creature:cleric',
            fusionId: null,
            notes: '',
          },
          { id: 'slot_3', creatureId: null, fusionId: null, notes: '' },
          { id: 'slot_4', creatureId: null, fusionId: '', notes: '' },
          { id: 'slot_5', creatureId: '', fusionId: null, notes: '' },
          { id: 'slot_6', creatureId: null, fusionId: null, notes: '' },
        ],
      },
    },
    clientChecks: {
      preflight: { errors: 0, warnings: 1, info: 0, creatures: 2 },
      dataVersion: '2026-12-19',
    },
  };
}

describe('githubHeaders', () => {
  it('builds the required GitHub API headers without a token', () => {
    expect(githubHeaders()).toEqual({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': GITHUB_USER_AGENT,
    });
    expect(githubHeaders('   ')).not.toHaveProperty('Authorization');
    expect(githubHeaders(null)).not.toHaveProperty('Authorization');
  });

  it('adds a Bearer Authorization header when a token is provided', () => {
    expect(githubHeaders('  ghp_example  ').Authorization).toBe('Bearer ghp_example');
  });
});

describe('reaction aggregation', () => {
  it('normalizes a GitHub reactions array and computes total/net', () => {
    const reactions = [
      { content: '+1', user: { login: 'a' } },
      { content: '+1', user: { login: 'b' } },
      { content: '-1', user: { login: 'c' } },
      { content: 'heart' },
      { content: 'laugh' },
      { content: 'hooray' },
      { content: 'confused' },
      { content: 'rocket' },
      { content: 'eyes' },
      { content: 'unknown-reaction' },
      'heart',
    ];
    expect(normalizeReactionCounts(reactions)).toEqual({
      up: 2,
      down: 1,
      heart: 2,
      laugh: 1,
      hooray: 1,
      confused: 1,
      rocket: 1,
      eyes: 1,
      total: 10,
      net: 1,
    });
  });

  it('normalizes aggregated GitHub counts objects (+1/-1 keys)', () => {
    expect(
      normalizeReactionCounts({
        total_count: 10,
        '+1': 5,
        '-1': 2,
        heart: 1,
        laugh: 0,
        hooray: 1,
        confused: 0,
        rocket: 1,
        eyes: 0,
      }),
    ).toEqual({
      up: 5,
      down: 2,
      heart: 1,
      laugh: 0,
      hooray: 1,
      confused: 0,
      rocket: 1,
      eyes: 0,
      total: 10,
      net: 3,
    });
  });

  it('also accepts normalized keys (KV payload shape) and nested reactions', () => {
    expect(normalizeReactionCounts({ up: 3, down: 1, heart: 2 })).toEqual({
      up: 3,
      down: 1,
      heart: 2,
      laugh: 0,
      hooray: 0,
      confused: 0,
      rocket: 0,
      eyes: 0,
      total: 6,
      net: 2,
    });
    expect(normalizeReactionCounts({ reactions: { '+1': 4, '-1': 0, eyes: 2 } })).toMatchObject({
      up: 4,
      down: 0,
      eyes: 2,
      total: 6,
      net: 4,
    });
  });

  it('ignores invalid values and returns zeros for non-reaction inputs', () => {
    expect(
      normalizeReactionCounts({ up: -5, down: 'two', heart: Number.NaN, laugh: 1.9, eyes: 1e30 }),
    ).toMatchObject({ up: 0, down: 0, heart: 0, laugh: 1, eyes: Number.MAX_SAFE_INTEGER });
    expect(normalizeReactionCounts(null)).toEqual({
      up: 0,
      down: 0,
      heart: 0,
      laugh: 0,
      hooray: 0,
      confused: 0,
      rocket: 0,
      eyes: 0,
      total: 0,
      net: 0,
    });
  });

  it('createVoteEntry preserves stable field order and optional error/warning', () => {
    const counts = normalizeReactionCounts({ '+1': 4, '-1': 1 });
    const entry = createVoteEntry(42, counts, '2026-12-22T12:00:00.000Z', {
      stale: false,
    });
    expect(Object.keys(entry)).toEqual([
      'issueNumber',
      'up',
      'down',
      'heart',
      'laugh',
      'hooray',
      'confused',
      'rocket',
      'eyes',
      'total',
      'net',
      'capturedAt',
      'stale',
    ]);
    expect(entry).toMatchObject({ issueNumber: 42, up: 4, down: 1, total: 5, net: 3, stale: false });
    const errored = createVoteEntry(7, normalizeReactionCounts([]), '2026-12-22T12:00:00.000Z', {
      error: 'not_found',
    });
    expect(errored.error).toBe('not_found');
    expect(errored.stale).toBe(false);
  });
});

describe('issue numbers, slugs and URLs', () => {
  it('parses and validates positive issue numbers', () => {
    expect(parseIssueNumber(12)).toBe(12);
    expect(parseIssueNumber('12')).toBe(12);
    expect(parseIssueNumber(' 0042 ')).toBe(42);
    expect(parseIssueNumber(0)).toBeNull();
    expect(parseIssueNumber(-1)).toBeNull();
    expect(parseIssueNumber(1.5)).toBeNull();
    expect(parseIssueNumber('abc')).toBeNull();
    expect(parseIssueNumber('')).toBeNull();
    expect(parseIssueNumber('999999999999999999999')).toBeNull();
  });

  it('extracts issue numbers from numbers, #refs, URLs and owner/repo#refs', () => {
    expect(extractIssueNumber(42)).toBe(42);
    expect(extractIssueNumber('#42')).toBe(42);
    expect(extractIssueNumber('https://github.com/IrulanSB/siralim-atlas/issues/123#issuecomment-9')).toBe(123);
    expect(extractIssueNumber('https://www.github.com/IrulanSB/siralim-atlas/issues/77/')).toBe(77);
    expect(extractIssueNumber('IrulanSB/siralim-atlas#55')).toBe(55);
    expect(extractIssueNumber('https://github.com/IrulanSB/siralim-atlas/pull/9')).toBeNull();
    expect(extractIssueNumber('not-an-issue')).toBeNull();
  });

  it('parses repo slugs from owner/repo and GitHub URLs', () => {
    expect(parseRepoSlug('IrulanSB/siralim-atlas')).toEqual({
      owner: 'IrulanSB',
      repo: 'siralim-atlas',
      slug: 'IrulanSB/siralim-atlas',
    });
    expect(parseRepoSlug('https://github.com/IrulanSB/siralim-atlas.git')).toEqual({
      owner: 'IrulanSB',
      repo: 'siralim-atlas',
      slug: 'IrulanSB/siralim-atlas',
    });
    expect(parseRepoSlug('https://example.com/IrulanSB/siralim-atlas')).toBeNull();
    expect(parseRepoSlug('just-a-slug')).toBeNull();
  });

  it('parses issue URLs with optional expected-repo enforcement', () => {
    const ref = parseIssueUrl('https://github.com/IrulanSB/siralim-atlas/issues/42');
    expect(ref).toEqual({
      owner: 'IrulanSB',
      repo: 'siralim-atlas',
      slug: 'IrulanSB/siralim-atlas',
      issueNumber: 42,
      url: 'https://github.com/IrulanSB/siralim-atlas/issues/42',
    });
    expect(extractIssueNumberFromUrl('https://github.com/IrulanSB/siralim-atlas/issues/42', 'IrulanSB/siralim-atlas')).toBe(42);
    expect(extractIssueNumberFromUrl('https://github.com/other/repo/issues/42', 'IrulanSB/siralim-atlas')).toBeNull();
    expect(parseIssueUrl('https://github.com/IrulanSB/siralim-atlas/pull/42')).toBeNull();
    expect(parseIssueUrl('https://evil.example/IrulanSB/siralim-atlas/issues/42')).toBeNull();
  });
});

describe('parseIssueNumbers', () => {
  it('accepts comma-separated and repeated params, deduping while preserving order', () => {
    expect(parseIssueNumbers(new URLSearchParams('issues=12,34')).issues).toEqual([12, 34]);
    expect(parseIssueNumbers(new URLSearchParams('issues=12&issues=34')).issues).toEqual([12, 34]);
    expect(parseIssueNumbers(new URLSearchParams('issues=12, 34,12')).issues).toEqual([12, 34]);
    expect(parseIssueNumbers(new URLSearchParams('issues=007')).issues).toEqual([7]);
  });

  it('accepts at most 100 tokens', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1).join(',');
    expect(parseIssueNumbers(new URLSearchParams(`issues=${hundred}`)).issues).toHaveLength(100);
    const hundredOne = Array.from({ length: 101 }, (_, i) => i + 1).join(',');
    const result = parseIssueNumbers(new URLSearchParams(`issues=${hundredOne}`));
    expect(result.issues).toEqual([]);
    expect(result.error).toContain('Too many issue numbers');
  });

  it('rejects missing, empty and invalid issue tokens', () => {
    for (const query of ['', 'issues=', 'issues=   ', 'issues=,']) {
      const result = parseIssueNumbers(new URLSearchParams(query));
      expect(result.error).toBeTruthy();
      expect(result.issues).toEqual([]);
    }
    for (const bad of ['0', '-1', 'abc', '1.5', '12,,34', '12,', '1e3']) {
      const result = parseIssueNumbers(new URLSearchParams(`issues=${bad}`));
      expect(result.error).toBeTruthy();
      expect(result.issues).toEqual([]);
    }
    expect(parseIssueNumbers(new URLSearchParams('issues=12,,34')).error).toContain('Empty issue number');
    expect(parseIssueNumbers(new URLSearchParams('issues=abc')).error).toContain('Invalid issue number');
  });
});

describe('parseNextLink', () => {
  it('extracts rel="next" from a GitHub Link header', () => {
    const header =
      '<https://api.github.com/repositories/1/issues/12/reactions?per_page=100&page=2>; rel="next", ' +
      '<https://api.github.com/repositories/1/issues/12/reactions?per_page=100&page=5>; rel="last"';
    expect(parseNextLink(header)).toBe(
      'https://api.github.com/repositories/1/issues/12/reactions?per_page=100&page=2',
    );
    expect(parseNextLink(header, 'https://api.github.com')).toBe(
      'https://api.github.com/repositories/1/issues/12/reactions?per_page=100&page=2',
    );
  });

  it('returns null when there is no next link or the header is empty', () => {
    expect(parseNextLink(null)).toBeNull();
    expect(parseNextLink('')).toBeNull();
    expect(
      parseNextLink('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=3>; rel="last"'),
    ).toBeNull();
    expect(parseNextLink('<https://api.github.com/x?page=2>; rel=next')).toBe(
      'https://api.github.com/x?page=2',
    );
  });

  it('rejects next links pointing at a different origin when allowedOrigin is set', () => {
    const evil = '<https://evil.example/steal?page=2>; rel="next"';
    expect(parseNextLink(evil)).toBe('https://evil.example/steal?page=2');
    expect(parseNextLink(evil, 'https://api.github.com')).toBeNull();
    expect(parseNextLink('<javascript:alert(1)>; rel="next"')).toBeNull();
  });
});

describe('cache keys and config helpers', () => {
  it('builds consolidated cache keys', () => {
    expect(ATLAS_VOTES_KEY).toBe('v1:atlas:votes');
    expect(ATLAS_PENDING_KEY).toBe('v1:atlas:pending');
    expect(SITE_SUMMARY_KEY).toBe('v1:site:summary');
    expect(SITE_HITS_KEY).toBe('v1:site:hits');
    expect(KV_RETENTION_SECONDS).toBe(2_592_000);
    expect(repoReleasesKey('siralim-atlas')).toBe('v1:repo:siralim-atlas:releases');
    expect(repoIssueKey('siralim-atlas', 12)).toBe('v1:repo:siralim-atlas:issue:12');

    const query = { labels: ['Enhancement', 'roadmap'], state: 'open' as const, sort: 'reactions' as const, limit: 20 };
    const key = repoIssuesKey('siralim-atlas', query);
    expect(key).toMatch(/^v1:repo:siralim-atlas:issues:[0-9a-f]{8}$/);
    expect(repoIssuesKey('siralim-atlas', { ...query, labels: ['enhancement', 'ROADMAP'] })).toBe(key);
    expect(repoIssuesKey('siralim-atlas', { ...query, limit: 10 })).not.toBe(key);
    expect(repoIssuesKey('siralim-atlas', { ...query, sort: 'created' })).not.toBe(key);
    expect(hashQuery(canonicalizeRepoIssuesQuery(query))).toBe(key.split(':').at(-1));
    expect(hashQuery('')).toBe('811c9dc5');
  });

  it('parses CACHE_TTL_SECONDS with defaults, clamping and invalid fallbacks', () => {
    expect(parseCacheTtlSeconds(undefined)).toBe(3600);
    expect(parseCacheTtlSeconds('not-a-number')).toBe(3600);
    expect(parseCacheTtlSeconds('-5')).toBe(3600);
    expect(parseCacheTtlSeconds('0')).toBe(3600);
    expect(parseCacheTtlSeconds('30')).toBe(60);
    expect(parseCacheTtlSeconds('120')).toBe(120);
  });

  it('parses the repo allowlist case-insensitively and supports owner/repo tokens', () => {
    const defaults = parseAllowedRepos(undefined, 'IrulanSB');
    expect(defaults.map((entry) => entry.repo)).toEqual([
      'siralim-atlas',
      'FE-Field-Guide',
      'IrulanSB.github.io',
      'iru-api',
    ]);
    expect(defaults[0]).toEqual({
      owner: 'IrulanSB',
      repo: 'siralim-atlas',
      full: 'IrulanSB/siralim-atlas',
      key: 'siralim-atlas',
    });
    expect(resolveAllowedRepo('fe-field-guide', defaults)?.repo).toBe('FE-Field-Guide');
    expect(resolveAllowedRepo('unknown', defaults)).toBeNull();
    expect(resolveAllowedRepo('../bad', defaults)).toBeNull();

    const custom = parseAllowedRepos('siralim-atlas, IrulanSB/FE-Field-Guide, other/repo, bad name, , siralim-atlas', 'IrulanSB');
    expect(custom.map((entry) => entry.repo)).toEqual(['siralim-atlas', 'FE-Field-Guide']);
    expect(parseAllowedRepos(' , bad name ', 'IrulanSB').map((entry) => entry.repo)).toEqual(
      DEFAULT_ALLOWED_REPOS.split(','),
    );
    expect(isValidRepoName('FE-Field-Guide')).toBe(true);
    expect(isValidRepoName('..')).toBe(false);
    expect(isValidRepoName('a/b')).toBe(false);
    expect(isValidRepoName('')).toBe(false);
  });

  it('normalizes site URLs and UTC day strings', () => {
    expect(normalizeSiteUrl('https://example.github.io/app', 'https://fallback/')).toBe(
      'https://example.github.io/app/',
    );
    expect(normalizeSiteUrl('https://example.github.io/app/', 'x')).toBe('https://example.github.io/app/');
    expect(normalizeSiteUrl('javascript:alert(1)', 'https://fallback/')).toBe('https://fallback/');
    expect(utcDayFrom('2026-12-22T23:59:59.000Z')).toBe('2026-12-22');
    expect(utcDayFrom(new Date('2026-12-23T00:00:00.000Z'))).toBe('2026-12-23');
    expect(utcDayFrom('not-a-date')).toBe('');
  });
});

describe('CORS and JSON response helpers', () => {
  const requestWithOrigin = (origin: string | null) =>
    new Request('https://votes.example/health', {
      headers: origin ? { Origin: origin } : {},
    });

  it('resolves wildcard and restricted origins', () => {
    expect(resolveCorsOrigin(requestWithOrigin('https://app.example'), '*')).toBe('*');
    expect(resolveCorsOrigin(requestWithOrigin('https://app.example'), undefined)).toBe('*');
    expect(resolveCorsOrigin(requestWithOrigin('https://app.example'), 'https://app.example')).toBe(
      'https://app.example',
    );
    expect(
      resolveCorsOrigin(requestWithOrigin('https://APP.example'), 'https://other.example, https://app.example'),
    ).toBe('https://app.example');
    expect(resolveCorsOrigin(requestWithOrigin('https://evil.example'), 'https://app.example')).toBeNull();
    expect(resolveCorsOrigin(requestWithOrigin(null), 'https://app.example')).toBeNull();
  });

  it('builds CORS headers with Vary only for non-wildcard origins', () => {
    expect(corsHeaders('*')).toMatchObject({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    });
    expect(corsHeaders('*')).not.toHaveProperty('Vary');
    expect(corsHeaders('https://app.example')).toMatchObject({
      'Access-Control-Allow-Origin': 'https://app.example',
      Vary: 'Origin',
    });
    expect(corsHeaders(null)).toEqual({});
  });

  it('jsonResponse sets JSON, no-store, security and CORS headers', async () => {
    const response = jsonResponse({ ok: true }, { status: 201, corsOrigin: 'https://app.example' });
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('preflightResponse returns 204 with CORS and security headers', () => {
    const response = preflightResponse('*');
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe(
      'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    );
    expect(response.headers.get('access-control-allow-headers')).toBe(
      'Content-Type, Accept, Authorization, X-Admin-Token, X-Ballot-Token',
    );
    expect(response.headers.get('access-control-max-age')).toBe('86400');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('extractPacket', () => {
  it('extracts raw compact and pretty JSON packets', () => {
    const packet = makePacket();
    const compact = JSON.stringify(packet);
    const pretty = JSON.stringify(packet, null, 2);
    for (const input of [compact, pretty, `  ${compact}  `]) {
      const result = extractPacket(input);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.packet).toEqual(packet);
    }
  });

  it('extracts fenced ```json, ~~~json, and no-newline fences', () => {
    const packet = makePacket();
    const compact = JSON.stringify(packet);
    const pretty = JSON.stringify(packet, null, 2);
    const inputs = [
      `\`\`\`json\n${pretty}\n\`\`\``,
      `\`\`\`\n${pretty}\n\`\`\``,
      `~~~json\n${compact}\n~~~`,
      `\`\`\`json ${compact} \`\`\``,
    ];
    for (const input of inputs) {
      const result = extractPacket(input);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.packet.submissionId).toBe(packet.submissionId);
    }
  });

  it('extracts <submission_packet> blocks, including fenced JSON inside tags', () => {
    const packet = makePacket();
    const pretty = JSON.stringify(packet, null, 2);
    const compact = JSON.stringify(packet);
    for (const input of [
      `<submission_packet>\n${pretty}\n</submission_packet>`,
      `<submission_packet id="x">\`\`\`json\n${compact}\n\`\`\`</submission_packet>`,
      `Some intro\n<submission_packet>${compact}</submission_packet>\nSome outro`,
    ]) {
      const result = extractPacket(input);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.packet.submissionId).toBe(packet.submissionId);
    }
  });

  it('extracts the GitHub issue-form "### Submission packet" section', () => {
    const packet = makePacket();
    const pretty = JSON.stringify(packet, null, 2);
    const bodies = [
      `### Submission packet (JSON)\n\n${pretty}\n\n### Additional context for the reviewer (optional)\n\n- [X] Public notes\n`,
      `### Submission packet (JSON)\n\n\`\`\`json\n${pretty}\n\`\`\`\n\n### Additional context\n\n- [X] ok\n`,
      `### Submission packet (JSON)\n\n~~~json\n${JSON.stringify(packet)}\n~~~\n\n### Additional context\n\n_No response_\n`,
    ];
    for (const body of bodies) {
      const result = extractPacket(body);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.packet.submissionId).toBe(packet.submissionId);
    }
  });

  it('scans embedded JSON surrounded by markdown', () => {
    const packet = makePacket();
    const embedded = `Here is the packet:\n\nsome text {"not":"a packet"}\n\n${JSON.stringify(packet)}\n\nThanks!`;
    const result = extractPacket(embedded);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.packet).toEqual(packet);
  });

  it('supports legacy formatVersion 1 packets', () => {
    const packet = { ...makePacket(), formatVersion: 1 };
    const result = extractPacket(JSON.stringify(packet));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.packet.formatVersion).toBe(1);
  });

  it('returns parseError-style errors for missing, malformed, truncated and wrong-format bodies', () => {
    const cases: Array<[unknown, string]> = [
      ['', 'empty'],
      ['   ', 'empty'],
      [null, 'empty'],
      ['no json here', 'No submission packet'],
      ['### Submission packet\n\n_No response_\n', 'No submission packet'],
      ['```json\n{bad\n```', 'No submission packet'],
      ['{ "format": "something-else", "formatVersion": 2 }', 'not a'],
      ['```json\n{ "format": "siralim-atlas-submission", "formatVersion": 3 }\n```', 'formatVersion'],
    ];
    for (const [input, expected] of cases) {
      const result = extractPacket(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(expected);
    }

    const packet = makePacket();
    const compact = JSON.stringify(packet);
    const truncatedInputs = [
      compact.slice(0, 80),
      `\`\`\`json\n${compact.slice(0, 120)}`,
      `### Submission packet (JSON)\n\n${compact.slice(0, 100)}`,
      `<submission_packet>${compact.slice(0, 60)}</submission_packet>`,
    ];
    for (const input of truncatedInputs) {
      const result = extractPacket(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('malformed or truncated');
    }
  });

  it('never throws on odd inputs', () => {
    expect(() => extractPacket({} as unknown)).not.toThrow();
    expect(() => extractPacket('{{{{{{' as string)).not.toThrow();
    expect(extractPacket(undefined).ok).toBe(false);
    expect(extractPacket('```json\n' + '{"a":'.repeat(5000)).ok).toBe(false);
  });
});

describe('pending preview', () => {
  it('builds safe bounded metadata without exposing build notes, slot notes, gear or raw packet', () => {
    const packet = makePacket();
    const { preview, parseError } = parsePendingPacket(`\`\`\`json\n${JSON.stringify(packet)}\n\`\`\``);
    expect(parseError).toBeUndefined();
    expect(preview).not.toBeNull();
    if (!preview) return;

    expect(preview).toMatchObject({
      formatVersion: 2,
      submissionId: 'sub_abc123def456',
      title: 'Cleric Angel Wall',
      name: 'Cleric Angel Wall Build',
      credit: 'Test Player',
      author: 'Test Player',
      stage: 'story',
      specializationId: 'spec:cleric',
      specName: 'Cleric',
      rd: 60,
      testedRd: 60,
      tags: ['beginner-friendly', 'tanky'],
      experimental: false,
      summary: 'A sturdy wall of angels that keeps the party alive.',
      description: 'A sturdy wall of angels that keeps the party alive.',
      strategy:
        'Open with the wall, keep shields up every turn, then grind bosses down safely with sustained damage.',
      commentary: {
        turnOrder: 'Turn 1: shield the healer, then buff, then grind.',
        macros: 'Repeat shields each turn.',
        statPriorities: 'Health and defense first.',
        matchups: 'Good against single-target bosses.',
        weakness: 'Slow against spread damage.',
        whenToUse: 'Story era pushing.',
        gate: 'Unlock Cleric.',
        mandatory: 'Cleric Angel.',
        anointNotes: 'Take defensive anointments.',
        relicNotes: 'Give the relic to slot 1.',
        changelog: 'Initial version.',
        contentWarnings: ['Mild grind'],
      },
      partyCount: 2,
      party: [
        { creatureId: 'creature:angel', fusionId: 'creature:guardian' },
        { creatureId: 'creature:cleric', fusionId: null },
        { creatureId: null, fusionId: null },
        { creatureId: null, fusionId: null },
        { creatureId: null, fusionId: null },
        { creatureId: null, fusionId: null },
      ],
    });

    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain('SECRET_BUILD_NOTES_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('SLOT_NOTE_SECRET');
    expect(serialized).not.toContain('ARTIFACT_SECRET');
    expect(serialized).not.toContain('NETHER_SECRET');
    expect(serialized).not.toContain('clientChecks');
    expect(preview).not.toHaveProperty('build');
    expect(preview.party).toHaveLength(6);
  });

  it('bounds oversized metadata and commentary', () => {
    const packet = makePacket();
    packet.content.title = 'T'.repeat(500);
    packet.content.credit = 'C'.repeat(500);
    packet.content.summary = 'S'.repeat(2000);
    packet.content.strategy = 'G'.repeat(5000);
    packet.content.turnOrder = 'O'.repeat(2000);
    packet.content.macros = 'M'.repeat(2000);
    packet.content.tags = Array.from({ length: 20 }, (_, i) => `tag-${i}-${'x'.repeat(100)}`);
    packet.content.contentWarnings = Array.from({ length: 30 }, (_, i) => `warning-${i}-${'w'.repeat(400)}`);
    packet.content.build.party[0].creatureId = 'c'.repeat(500);
    packet.content.build.party[1].fusionId = 'f'.repeat(500);

    const preview = buildPendingPreview(packet);
    expect(preview).not.toBeNull();
    if (!preview) return;
    expect(preview.title.length).toBeLessThanOrEqual(PREVIEW_LIMITS.title);
    expect(preview.credit.length).toBeLessThanOrEqual(PREVIEW_LIMITS.credit);
    expect(preview.summary.length).toBeLessThanOrEqual(PREVIEW_LIMITS.summary);
    expect(preview.strategy.length).toBeLessThanOrEqual(PREVIEW_LIMITS.strategy);
    expect(preview.commentary.turnOrder!.length).toBeLessThanOrEqual(PREVIEW_LIMITS.commentary);
    expect(preview.commentary.macros!.length).toBeLessThanOrEqual(PREVIEW_LIMITS.commentary);
    expect(preview.tags).toHaveLength(PREVIEW_LIMITS.tags);
    expect(preview.tags.every((tag) => tag.length <= PREVIEW_LIMITS.tag)).toBe(true);
    expect(preview.commentary.contentWarnings).toHaveLength(PREVIEW_LIMITS.contentWarnings);
    expect(
      preview.commentary.contentWarnings!.every((warning) => warning.length <= PREVIEW_LIMITS.contentWarning),
    ).toBe(true);
    expect(preview.party[0].creatureId!.length).toBeLessThanOrEqual(PREVIEW_LIMITS.id);
    expect(preview.party[1].fusionId!.length).toBeLessThanOrEqual(PREVIEW_LIMITS.id);
    expect(JSON.stringify(preview).length).toBeLessThan(6000);
  });

  it('handles defensive alternate packet shapes', () => {
    const alternate = {
      format: SUBMISSION_FORMAT,
      formatVersion: 1,
      submissionId: 'sub_legacy12345',
      title: 'Top-level title',
      credit: 'Top-level credit',
      meta: { summary: 'Meta summary text.', rd: 88 },
      submission: { author: 'Ignored when credit present' },
      build: {
        name: 'Build name fallback',
        specializationId: 'spec:pyromancer',
        specName: 'Pyromancer',
        party: [
          { creatureId: 'creature:a', fusionId: null },
          { creatureId: '', fusionId: 'creature:b' },
          {},
        ],
      },
      experimental: true,
    };
    const preview = buildPendingPreview(alternate);
    expect(preview).not.toBeNull();
    if (!preview) return;
    expect(preview).toMatchObject({
      formatVersion: 1,
      submissionId: 'sub_legacy12345',
      title: 'Top-level title',
      credit: 'Top-level credit',
      author: 'Top-level credit',
      summary: 'Meta summary text.',
      rd: 88,
      testedRd: 88,
      stage: null,
      specializationId: 'spec:pyromancer',
      specName: 'Pyromancer',
      tags: [],
      experimental: true,
      strategy: '',
      commentary: {},
      partyCount: 1,
    });
    expect(preview.party).toEqual([
      { creatureId: 'creature:a', fusionId: null },
      { creatureId: null, fusionId: 'creature:b' },
      { creatureId: null, fusionId: null },
      { creatureId: null, fusionId: null },
      { creatureId: null, fusionId: null },
      { creatureId: null, fusionId: null },
    ]);
    expect(buildPendingPreview(null)).toBeNull();
    expect(buildPendingPreview('nope')).toBeNull();
  });

  it('parsePendingPacket reports parseError for malformed or missing packets', () => {
    const malformed = parsePendingPacket('```json\n{"format":"siralim-atlas-submission","formatVersion":2');
    expect(malformed.preview).toBeNull();
    expect(malformed.parseError).toContain('malformed or truncated');

    const missing = parsePendingPacket('Just an issue body with no packet.');
    expect(missing.preview).toBeNull();
    expect(missing.parseError).toBeTruthy();

    const empty = parsePendingPacket('');
    expect(empty.preview).toBeNull();
    expect(empty.parseError).toContain('empty');
  });
});

describe('consolidated cache documents and freshness', () => {
  it('builds and parses stored vote records and votes cache documents', () => {
    const counts = normalizeReactionCounts({ up: 2, down: 1, heart: 1 });
    const stored = storedVoteRecordFromCounts(counts, '2026-12-22T11:00:00Z');
    expect(stored).toEqual({
      up: 2,
      down: 1,
      heart: 1,
      laugh: 0,
      hooray: 0,
      confused: 0,
      rocket: 0,
      eyes: 0,
      total: 4,
      net: 1,
      capturedAt: '2026-12-22T11:00:00.000Z',
    });
    expect(parseStoredVoteRecord(stored)).toEqual(stored);
    expect(parseStoredVoteRecord({ ...stored, capturedAt: 'nope' })).toBeNull();
    expect(parseStoredVoteRecord({ nonsense: true })).toBeNull();
    expect(parseStoredVoteRecord(null)).toBeNull();

    const raw = JSON.stringify({
      version: 1,
      repo: 'IrulanSB/siralim-atlas',
      updatedAt: '2026-12-22T11:00:00.000Z',
      entries: {
        '12': stored,
        bogus: stored,
        '34': { ...stored, capturedAt: 'not-a-date' },
        '56': { nonsense: true },
      },
    });
    const parsed = parseVotesCacheDocument(raw, 'IrulanSB/siralim-atlas');
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!.entries)).toEqual(['12']);
    expect(parsed!.entries['12']).toEqual(stored);
    expect(parsed!.updatedAt).toBe('2026-12-22T11:00:00.000Z');
    expect(parseVotesCacheDocument(raw, 'Other/repo')).toBeNull();
    expect(parseVotesCacheDocument(raw)).not.toBeNull();
    expect(parseVotesCacheDocument('{broken', 'IrulanSB/siralim-atlas')).toBeNull();
    expect(parseVotesCacheDocument(JSON.stringify({ version: 2, repo: 'x', entries: {} }), 'x')).toBeNull();
    expect(parseVotesCacheDocument(JSON.stringify({ version: 1, repo: 'x', entries: [] }), 'x')).toBeNull();
    expect(emptyVotesDocument('IrulanSB/siralim-atlas')).toEqual({
      version: 1,
      repo: 'IrulanSB/siralim-atlas',
      updatedAt: '',
      entries: {},
    });
  });

  it('treats entries as fresh through the TTL boundary and stale after it', () => {
    const nowMs = Date.parse('2026-12-22T13:00:00.000Z');
    const capturedAt = '2026-12-22T12:00:00.000Z';
    expect(isFreshTimestamp(capturedAt, nowMs, 3600)).toBe(true);
    expect(isFreshTimestamp(capturedAt, nowMs + 1, 3600)).toBe(false);
    expect(isFreshTimestamp(capturedAt, nowMs - 1000, 3600)).toBe(true);
    expect(isFreshTimestamp('not-a-date', nowMs, 3600)).toBe(false);
    expect(isFreshTimestamp(null, nowMs, 3600)).toBe(false);
  });

  it('parses site hit documents and rejects corrupt counters', () => {
    const valid = {
      version: 1,
      day: '2026-12-22',
      today: 3,
      total: 10,
      updatedAt: '2026-12-22T12:00:00Z',
    };
    expect(parseSiteHitsDocument(JSON.stringify(valid))).toEqual({
      ...valid,
      updatedAt: '2026-12-22T12:00:00.000Z',
    });
    expect(parseSiteHitsDocument(null)).toBeNull();
    expect(parseSiteHitsDocument('{broken')).toBeNull();
    expect(parseSiteHitsDocument(JSON.stringify({ ...valid, version: 2 }))).toBeNull();
    expect(parseSiteHitsDocument(JSON.stringify({ ...valid, day: '22-12-2026' }))).toBeNull();
    expect(parseSiteHitsDocument(JSON.stringify({ ...valid, today: -1 }))).toBeNull();
    expect(parseSiteHitsDocument(JSON.stringify({ ...valid, total: 1.5 }))).toBeNull();
    expect(parseSiteHitsDocument(JSON.stringify({ ...valid, updatedAt: 'nope' }))).toBeNull();
  });

  it('validates anonymous hit bodies, path shape and the 1 KB limit', () => {
    expect(validateHitRequestBody('')).toEqual({ ok: true });
    expect(validateHitRequestBody('  ')).toEqual({ ok: true });
    expect(validateHitRequestBody('{}')).toEqual({ ok: true });
    expect(validateHitRequestBody('{"path":"/"}')).toEqual({ ok: true });
    expect(validateHitRequestBody('{"path":"/siralim-atlas/","ignored":123}')).toEqual({ ok: true });

    for (const [text, error] of [
      ['{broken', 'invalid_body'],
      ['[]', 'invalid_body'],
      ['"text"', 'invalid_body'],
      ['null', 'invalid_body'],
    ] as const) {
      const result = validateHitRequestBody(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.error).toBe(error);
      }
    }
    for (const badPath of ['5', '""', '"no-slash"', `"/${'a'.repeat(257)}"`, '"/bad\\u0000path"']) {
      const result = validateHitRequestBody(`{"path":${badPath}}`);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.error).toBe('invalid_path');
      }
    }
    const tooLarge = validateHitRequestBody('x'.repeat(1025));
    expect(tooLarge).toMatchObject({ ok: false, status: 413, error: 'payload_too_large' });
    const multibyte = validateHitRequestBody(JSON.stringify({ pad: 'é'.repeat(600) }));
    expect(multibyte).toMatchObject({ ok: false, status: 413, error: 'payload_too_large' });
  });
});

describe('generic query parsing', () => {
  it('parses and sanitizes labels from comma lists and repeated params', () => {
    expect(parseLabelsParam(new URLSearchParams(''))).toEqual({ value: [] });
    expect(parseLabelsParam(new URLSearchParams('labels='))).toEqual({ value: [] });
    expect(parseLabelsParam(new URLSearchParams('labels=enhancement, roadmap,Status:Pending'))).toEqual({
      value: ['enhancement', 'roadmap', 'Status:Pending'],
    });
    expect(
      parseLabelsParam(new URLSearchParams('labels=enhancement,roadmap&labels=Enhancement,good first issue')),
    ).toEqual({ value: ['enhancement', 'roadmap', 'good first issue'] });

    const tooMany = parseLabelsParam(new URLSearchParams('labels=a,b,c,d,e,f'));
    expect(tooMany.value).toBeNull();
    expect(tooMany.error).toContain('max 5');
    for (const bad of ['bad!label', 'a'.repeat(41), '-leading', ':status', 'quote"label']) {
      const result = parseLabelsParam(new URLSearchParams(`labels=${encodeURIComponent(bad)}`));
      expect(result.value).toBeNull();
      expect(result.error).toContain('Invalid label');
    }
  });

  it('parses issues query defaults and rejects invalid values', () => {
    expect(parseRepoIssuesQuery(new URLSearchParams(''))).toEqual({
      query: { labels: [], state: 'open', sort: 'reactions', limit: 20 },
    });
    expect(
      parseRepoIssuesQuery(
        new URLSearchParams('labels=enhancement,roadmap&state=closed&sort=created&limit=30'),
      ).query,
    ).toEqual({
      labels: ['enhancement', 'roadmap'],
      state: 'closed',
      sort: 'created',
      limit: 30,
    });
    expect(parseRepoIssuesQuery(new URLSearchParams('state=all&sort=updated&limit=1')).query).toMatchObject({
      state: 'all',
      sort: 'updated',
      limit: 1,
    });
    expect(parseLimitParam(null, 10, 30)).toEqual({ value: 10 });
    expect(parseLimitParam('', 10, 30)).toEqual({ value: 10 });
    expect(parseLimitParam('1', 10, 30)).toEqual({ value: 1 });
    expect(parseLimitParam('30', 10, 30)).toEqual({ value: 30 });
    expect(parseLimitParam('31', 10, 30).value).toBeNull();
    expect(parseLimitParam('0', 10, 30).value).toBeNull();
    expect(parseLimitParam('1.5', 10, 30).value).toBeNull();
    expect(parseLimitParam('10abc', 10, 30).value).toBeNull();
    for (const query of ['state=pending', 'sort=popular', 'limit=0', 'limit=31', 'limit=abc', 'labels=a,b,c,d,e,f']) {
      const result = parseRepoIssuesQuery(new URLSearchParams(query));
      expect(result.query).toBeNull();
      expect(result.error).toBeTruthy();
    }
  });
});

describe('release normalization', () => {
  const releaseRaw = {
    id: 7,
    tag_name: 'v1.2.3',
    name: '',
    body: 'B'.repeat(900),
    published_at: '2026-12-22T15:22:12Z',
    prerelease: true,
    draft: false,
    html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.2.3',
  };

  it('normalizes releases with bounded body excerpts and stable field order', () => {
    const release = normalizeRelease(releaseRaw, 'IrulanSB', 'siralim-atlas');
    expect(release).not.toBeNull();
    expect(Object.keys(release!)).toEqual([
      'id',
      'tag',
      'name',
      'url',
      'publishedAt',
      'prerelease',
      'draft',
      'bodyExcerpt',
    ]);
    expect(release).toMatchObject({
      id: 7,
      tag: 'v1.2.3',
      name: 'v1.2.3',
      url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.2.3',
      publishedAt: '2026-12-22T15:22:12.000Z',
      prerelease: true,
      draft: false,
    });
    expect(release!.bodyExcerpt.length).toBeLessThanOrEqual(RELEASE_BODY_EXCERPT_MAX);
    expect(release!.bodyExcerpt.endsWith('…')).toBe(true);
  });

  it('falls back for missing names/URLs/timestamps and rejects invalid releases', () => {
    const release = normalizeRelease(
      {
        tag_name: 'v2 beta',
        created_at: '2026-12-20T10:00:00Z',
        html_url: 'javascript:alert(1)',
        body: null,
        id: 'not-a-number',
      },
      'IrulanSB',
      'siralim-atlas',
    );
    expect(release).toEqual({
      id: null,
      tag: 'v2 beta',
      name: 'v2 beta',
      url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2%20beta',
      publishedAt: '2026-12-20T10:00:00.000Z',
      prerelease: false,
      draft: false,
      bodyExcerpt: '',
    });
    expect(normalizeRelease({ tag_name: '   ' }, 'IrulanSB', 'siralim-atlas')).toBeNull();
    expect(normalizeRelease(null, 'IrulanSB', 'siralim-atlas')).toBeNull();
    expect(normalizeRelease({ name: 'no tag' }, 'IrulanSB', 'siralim-atlas')).toBeNull();
  });

  it('picks the first stable release for latest fallback', () => {
    const make = (tag: string, extra: Record<string, unknown> = {}) =>
      normalizeRelease(
        { tag_name: tag, html_url: `https://github.com/IrulanSB/siralim-atlas/releases/tag/${tag}`, ...extra },
        'IrulanSB',
        'siralim-atlas',
      )!;
    const draft = make('v3', { draft: true });
    const prerelease = make('v2', { prerelease: true });
    const stable = make('v1.5', { name: 'Stable 1.5' });
    const older = make('v1');
    expect(pickLatestRelease([draft, prerelease, stable, older])).toEqual({
      tag: 'v1.5',
      name: 'Stable 1.5',
      url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.5',
      publishedAt: null,
    });
    expect(releaseSummary(stable)).toEqual({
      tag: 'v1.5',
      name: 'Stable 1.5',
      url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.5',
      publishedAt: null,
    });
    expect(pickLatestRelease([draft, prerelease])).toBeNull();
    expect(pickLatestRelease([])).toBeNull();
  });

  it('parses and validates release summaries and releases cache documents', () => {
    const release = normalizeRelease(releaseRaw, 'IrulanSB', 'siralim-atlas')!;
    const latest = releaseSummary(release);
    expect(parseReleaseSummary(latest)).toEqual(latest);
    expect(parseRepoRelease(release)).toEqual(release);
    expect(parseReleaseSummary({ ...latest, url: 'https://evil.example/release' })).toBeNull();
    expect(parseReleaseSummary({ ...latest, publishedAt: 'not-a-date' })).toBeNull();
    expect(parseReleaseSummary({ ...latest, publishedAt: null })).toMatchObject({ publishedAt: null });
    expect(parseRepoRelease({ ...release, bodyExcerpt: 'x'.repeat(RELEASE_BODY_EXCERPT_MAX + 1) })).toBeNull();
    expect(parseRepoRelease({ ...release, prerelease: 'yes' })).toBeNull();
    expect(parseRepoRelease({ ...release, id: '7' })).toBeNull();

    const raw = JSON.stringify({
      version: 1,
      repo: 'siralim-atlas',
      capturedAt: '2026-12-22T12:00:00Z',
      latest,
      releases: [release],
    });
    const parsed = parseReleasesCacheDocument(raw, 'siralim-atlas');
    expect(parsed).toMatchObject({
      version: 1,
      repo: 'siralim-atlas',
      capturedAt: '2026-12-22T12:00:00.000Z',
      latest,
      releases: [release],
    });
    expect(parseReleasesCacheDocument(raw, 'FE-Field-Guide')).toBeNull();
    expect(parseReleasesCacheDocument('{broken', 'siralim-atlas')).toBeNull();
    expect(
      parseReleasesCacheDocument(
        JSON.stringify({
          version: 1,
          repo: 'siralim-atlas',
          capturedAt: '2026-12-22T12:00:00Z',
          latest: { tag: 1 },
          releases: [],
        }),
        'siralim-atlas',
      ),
    ).toBeNull();
    expect(
      parseReleasesCacheDocument(
        JSON.stringify({ version: 1, repo: 'siralim-atlas', capturedAt: 'nope', latest: null, releases: [] }),
        'siralim-atlas',
      ),
    ).toBeNull();
  });
});

describe('generic issue normalization and sorting', () => {
  const rawIssue = {
    number: 12,
    title: `  ${'T'.repeat(400)}  `,
    html_url: 'https://github.com/IrulanSB/siralim-atlas/issues/12',
    user: { login: 'alice' },
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-21T11:00:00Z',
    state: 'open',
    labels: [{ name: 'enhancement' }, 'roadmap', { name: 'enhancement' }, { name: '' }, null],
    comments: 4,
    body: 'SECRET_BODY',
  };
  const base = normalizeRepoIssueBase(rawIssue, 'IrulanSB', 'siralim-atlas')!;

  it('normalizes public issue metadata, labels and timestamps; excludes PRs', () => {
    expect(base).toMatchObject({
      number: 12,
      author: 'alice',
      url: 'https://github.com/IrulanSB/siralim-atlas/issues/12',
      htmlUrl: 'https://github.com/IrulanSB/siralim-atlas/issues/12',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-21T11:00:00.000Z',
      state: 'open',
      labels: ['enhancement', 'roadmap'],
      comments: 4,
    });
    expect(base.title.length).toBe(256);
    expect(base.title.endsWith('…')).toBe(true);
    expect(base).not.toHaveProperty('body');
    expect(normalizeLabelNames([{ name: 'x' }, 'x', ' y ', 5, null])).toEqual(['x', 'y']);

    expect(normalizeRepoIssueBase({ ...rawIssue, pull_request: {} }, 'IrulanSB', 'siralim-atlas')).toBeNull();
    expect(
      normalizeRepoIssueBase(
        { ...rawIssue, html_url: 'https://github.com/IrulanSB/siralim-atlas/pull/12' },
        'IrulanSB',
        'siralim-atlas',
      ),
    ).toBeNull();
    expect(normalizeRepoIssueBase({ ...rawIssue, number: 0 }, 'IrulanSB', 'siralim-atlas')).toBeNull();

    const odd = normalizeRepoIssueBase(
      { number: 9, title: null, state: 'closed', user: null, labels: 'nope', comments: -2, created_at: 'bad' },
      'IrulanSB',
      'siralim-atlas',
    );
    expect(odd).toEqual({
      number: 9,
      title: '',
      url: 'https://github.com/IrulanSB/siralim-atlas/issues/9',
      htmlUrl: 'https://github.com/IrulanSB/siralim-atlas/issues/9',
      author: 'unknown',
      createdAt: '',
      updatedAt: '',
      state: 'closed',
      labels: [],
      comments: 0,
    });
  });

  it('builds feed and detail issue shapes with normalized reactions', () => {
    const counts = normalizeReactionCounts({ up: 3, down: 1, heart: 2 });
    const issue = buildRepoIssue(base, counts);
    expect(Object.keys(issue)).toEqual([
      'number',
      'title',
      'url',
      'htmlUrl',
      'author',
      'createdAt',
      'updatedAt',
      'state',
      'labels',
      'comments',
      'reactions',
      'net',
    ]);
    expect(issue).toMatchObject({ number: 12, net: 2 });
    expect(issue.reactions).toEqual(counts);
    expect(issue).not.toHaveProperty('bodyExcerpt');

    const detail = buildRepoIssueDetail(base, counts, 'D'.repeat(1200));
    expect(detail.bodyExcerpt.length).toBe(ISSUE_BODY_EXCERPT_MAX);
    expect(detail.bodyExcerpt.endsWith('…')).toBe(true);
    expect(detail).toMatchObject({ number: 12, net: 2 });
  });

  it('sorts issues deterministically for reactions, created and updated', () => {
    const makeIssue = (
      number: number,
      raw: { up?: number; down?: number; heart?: number },
      createdAt: string,
      updatedAt: string,
    ) => {
      const b = normalizeRepoIssueBase(
        {
          number,
          title: `Issue ${number}`,
          created_at: createdAt,
          updated_at: updatedAt,
          state: 'open',
          labels: [],
          comments: 0,
        },
        'IrulanSB',
        'siralim-atlas',
      )!;
      return buildRepoIssue(
        b,
        normalizeReactionCounts({ up: raw.up ?? 0, down: raw.down ?? 0, heart: raw.heart ?? 0 }),
      );
    };
    const baseTime = '2026-12-20T10:00:00Z';
    const topNet = makeIssue(1, { up: 3, down: 1 }, baseTime, '2026-12-20T10:00:00Z'); // net 2, up 3, total 4
    const tiedUpLowerTotal = makeIssue(2, { up: 3, down: 1 }, baseTime, '2026-12-22T10:00:00Z'); // newer tie-break
    const higherTotal = makeIssue(3, { up: 3, down: 1, heart: 2 }, baseTime, '2026-12-19T10:00:00Z'); // total 6
    const lowerUp = makeIssue(4, { up: 2, down: 0, heart: 1 }, baseTime, '2026-12-23T10:00:00Z'); // up 2
    const higherNet = makeIssue(5, { up: 5, down: 1 }, baseTime, '2026-12-01T10:00:00Z'); // net 4
    const createdLater = makeIssue(6, { up: 0, down: 0 }, '2026-12-21T10:00:00Z', '2026-12-21T10:00:00Z');

    expect(
      sortRepoIssues([lowerUp, tiedUpLowerTotal, higherNet, higherTotal, topNet, createdLater], 'reactions').map(
        (i) => i.number,
      ),
    ).toEqual([5, 3, 2, 1, 4, 6]);
    expect(sortRepoIssues([topNet, createdLater, lowerUp], 'created').map((i) => i.number)).toEqual([6, 4, 1]);
    expect(sortRepoIssues([topNet, lowerUp, higherTotal], 'updated').map((i) => i.number)).toEqual([4, 1, 3]);

    const bases = [topNet, createdLater, lowerUp].map((issue) => ({ ...issue }));
    expect(sortRepoIssueBases(bases, 'created').map((i) => i.number)).toEqual([6, 4, 1]);
    expect(sortRepoIssueBases(bases, 'reactions').map((i) => i.number)).toEqual([4, 6, 1]);
  });

  it('validates cached issue objects and feed/issue cache documents', () => {
    const counts = normalizeReactionCounts({ up: 2, down: 1, heart: 1 });
    const issue = buildRepoIssue(base, counts);
    expect(parseRepoIssue(issue)).toEqual(issue);
    expect(parseRepoIssue({ ...issue, net: 99 })).toBeNull();
    expect(parseRepoIssue({ ...issue, reactions: { nope: 1 } })).toBeNull();
    expect(parseRepoIssue({ ...issue, url: 'https://evil.example/issues/12' })).toBeNull();
    expect(parseRepoIssue({ ...issue, number: 0 })).toBeNull();

    const detail = buildRepoIssueDetail(base, counts, 'Body');
    expect(parseRepoIssueDetail(detail)).toEqual(detail);
    expect(parseRepoIssueDetail({ ...detail, bodyExcerpt: 'x'.repeat(ISSUE_BODY_EXCERPT_MAX + 1) })).toBeNull();
    expect(parseRepoIssueDetail({ ...detail, bodyExcerpt: 5 })).toBeNull();

    const query = { labels: ['enhancement'], state: 'open' as const, sort: 'reactions' as const, limit: 5 };
    const doc = {
      version: 1,
      repo: 'siralim-atlas',
      capturedAt: '2026-12-22T12:00:00Z',
      query,
      issues: [issue],
    };
    const raw = JSON.stringify(doc);
    const parsed = parseRepoIssuesCacheDocument(raw, 'siralim-atlas', { ...query, labels: ['Enhancement'] });
    expect(parsed).toMatchObject({ repo: 'siralim-atlas', capturedAt: '2026-12-22T12:00:00.000Z' });
    expect(parsed!.issues).toEqual([issue]);
    expect(parseRepoIssuesCacheDocument(raw, 'siralim-atlas', { ...query, limit: 4 })).toBeNull();
    expect(parseRepoIssuesCacheDocument(raw, 'siralim-atlas', { ...query, sort: 'created' })).toBeNull();
    expect(parseRepoIssuesCacheDocument(raw, 'FE-Field-Guide', query)).toBeNull();
    expect(
      parseRepoIssuesCacheDocument(
        JSON.stringify({ ...doc, query: { ...query, labels: ['bad!label'] } }),
        'siralim-atlas',
        query,
      ),
    ).toBeNull();
    expect(
      parseRepoIssuesCacheDocument(
        JSON.stringify({ ...doc, issues: [issue, issue, issue, issue, issue, issue] }),
        'siralim-atlas',
        query,
      ),
    ).toBeNull();
    expect(parseRepoIssuesCacheDocument('{broken', 'siralim-atlas', query)).toBeNull();

    const rawSingle = JSON.stringify({
      version: 1,
      repo: 'siralim-atlas',
      capturedAt: '2026-12-22T12:00:00Z',
      issue: detail,
    });
    expect(parseRepoIssueCacheDocument(rawSingle, 'siralim-atlas', 12)?.issue).toEqual(detail);
    expect(parseRepoIssueCacheDocument(rawSingle, 'siralim-atlas', 13)).toBeNull();
    expect(parseRepoIssueCacheDocument(rawSingle, 'FE-Field-Guide', 12)).toBeNull();
    expect(parseRepoIssueCacheDocument('{broken', 'siralim-atlas', 12)).toBeNull();
  });
});

describe('shared builds and top-voted build selection', () => {
  it('extracts candidates with slugs, names, spec names and issue numbers', () => {
    const payload = {
      meta: { count: 5 },
      builds: [
        { id: 'shared:alpha', slug: 'alpha', name: 'Alpha Build', specName: 'Cleric', issueNumber: 12 },
        { id: 'shared:beta', buildName: 'Beta Build', build: { specName: 'Pyromancer' }, issueNumber: '34' },
        { slug: 'no-issue', name: 'No Issue' },
        { id: 'shared:gamma', name: 'Gamma', issueNumber: 0 },
        { id: 'shared:delta', name: 'Delta', issueNumber: 56 },
        null,
        'bad',
      ],
    };
    expect(parseSharedBuildCandidates(payload)).toEqual([
      { slug: 'alpha', name: 'Alpha Build', specName: 'Cleric', issueNumber: 12 },
      { slug: 'beta', name: 'Beta Build', specName: 'Pyromancer', issueNumber: 34 },
      { slug: 'delta', name: 'Delta', specName: null, issueNumber: 56 },
    ]);
    expect(parseSharedBuildCandidates({ builds: [] })).toEqual([]);
    expect(parseSharedBuildCandidates([{ slug: 'direct', issueNumber: 9 }])).toEqual([
      { slug: 'direct', name: 'direct', specName: null, issueNumber: 9 },
    ]);
    expect(parseSharedBuildCandidates({ builds: 'nope' })).toBeNull();
    expect(parseSharedBuildCandidates(null)).toBeNull();
    expect(buildSharedUrl('https://irulansb.github.io/siralim-atlas/', 'chain-lightning-evoker')).toBe(
      'https://irulansb.github.io/siralim-atlas/#/?shared=chain-lightning-evoker',
    );
    expect(buildSharedUrl('https://example.test/app', 'my build')).toBe(
      'https://example.test/app/#/?shared=my%20build',
    );
  });

  it('selects the top-voted build using net, up, total, then name tie-breaks', () => {
    const candidates = [
      { slug: 'beta', name: 'Beta', specName: null, issueNumber: 1 },
      { slug: 'alpha', name: 'Alpha', specName: 'Cleric', issueNumber: 2 },
      { slug: 'aardvark', name: 'Aardvark', specName: null, issueNumber: 3 },
      { slug: 'lower-up', name: 'Lower Up', specName: null, issueNumber: 4 },
      { slug: 'zero', name: 'Zero', specName: null, issueNumber: 5 },
      { slug: 'missing', name: 'Missing', specName: null, issueNumber: 6 },
    ];
    const counts = new Map<number, VoteCounts>([
      [1, normalizeReactionCounts({ up: 3, down: 1, heart: 2 })], // net 2, up 3, total 6
      [2, normalizeReactionCounts({ up: 3, down: 1, heart: 2 })], // same => Alpha before Beta
      [3, normalizeReactionCounts({ up: 3, down: 1, heart: 1 })], // total 5 loses to total 6
      [4, normalizeReactionCounts({ up: 2, down: 0, heart: 1 })], // up 2 loses to up 3
      [5, normalizeReactionCounts([])],
    ]);
    expect(
      selectTopVotedBuild(
        candidates,
        (issueNumber) => counts.get(issueNumber),
        'https://irulansb.github.io/siralim-atlas/',
      ),
    ).toEqual({
      slug: 'alpha',
      name: 'Alpha',
      specName: 'Cleric',
      net: 2,
      up: 3,
      down: 1,
      total: 6,
      url: 'https://irulansb.github.io/siralim-atlas/#/?shared=alpha',
    });
    expect(
      selectTopVotedBuild(
        candidates,
        (issueNumber) => (issueNumber === 4 ? normalizeReactionCounts({ up: 5, down: 1 }) : counts.get(issueNumber)),
        'https://irulansb.github.io/siralim-atlas/',
      ),
    ).toMatchObject({ slug: 'lower-up', net: 4, up: 5, down: 1, total: 6 });
    expect(selectTopVotedBuild(candidates, () => null, 'https://example.test/')).toBeNull();
    expect(
      selectTopVotedBuild(candidates, (n) => (n === 5 ? normalizeReactionCounts([]) : null), 'https://example.test/'),
    ).toBeNull();
    expect(selectTopVotedBuild([], () => null, 'https://example.test/')).toBeNull();
  });

  it('validates cached top-voted build objects', () => {
    const top = {
      slug: 'alpha',
      name: 'Alpha',
      specName: 'Cleric',
      net: 2,
      up: 3,
      down: 1,
      total: 6,
      url: 'https://irulansb.github.io/siralim-atlas/#/?shared=alpha',
    };
    expect(parseTopVotedBuild(top)).toEqual(top);
    expect(parseTopVotedBuild(null)).toBeNull();
    expect(parseTopVotedBuild({ ...top, net: 99 })).toBeNull();
    expect(parseTopVotedBuild({ ...top, total: 3 })).toBeNull();
    expect(parseTopVotedBuild({ ...top, url: 'http://example.test/x' })).toBeNull();
    expect(parseTopVotedBuild({ ...top, specName: 5 })).toBeNull();
    expect(parseTopVotedBuild({ ...top, up: -1 })).toBeNull();
  });
});
