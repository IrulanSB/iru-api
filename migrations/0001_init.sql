-- iru-api v4.0.0 Atlas D1 schema
-- D1 is the source of truth for submissions, votes, reactions, rate limits and
-- cache version metadata; KV (IRU_KV) is only a throttled read cache.

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  build_hash TEXT NOT NULL UNIQUE,
  build_json TEXT NOT NULL,
  title TEXT NOT NULL,
  credit TEXT NOT NULL,
  era TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  strategy TEXT NOT NULL DEFAULT '',
  extras_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'in_review', 'approved', 'needs_changes', 'declined')),
  reviewer_note TEXT,
  supersedes TEXT,
  revision_number INTEGER NOT NULL DEFAULT 1,
  revision_history_json TEXT NOT NULL DEFAULT '[]',
  held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1)),
  filter_reason_codes TEXT NOT NULL DEFAULT '[]',
  slug TEXT,
  reviewer TEXT,
  reviewed_at TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status);
CREATE INDEX IF NOT EXISTS idx_submissions_held ON submissions(held);
CREATE INDEX IF NOT EXISTS idx_submissions_created ON submissions(created_at);
CREATE INDEX IF NOT EXISTS idx_submissions_slug ON submissions(slug);

CREATE TABLE IF NOT EXISTS votes (
  submission_id TEXT NOT NULL,
  ballot_id TEXT NOT NULL,
  value TEXT NOT NULL CHECK (value IN ('up', 'down')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (submission_id, ballot_id)
);

CREATE INDEX IF NOT EXISTS idx_votes_submission ON votes(submission_id);
CREATE INDEX IF NOT EXISTS idx_votes_ballot ON votes(ballot_id);

CREATE TABLE IF NOT EXISTS reactions (
  submission_id TEXT NOT NULL,
  ballot_id TEXT NOT NULL,
  reaction TEXT NOT NULL CHECK (reaction IN ('heart', 'laugh', 'hooray', 'confused', 'rocket', 'eyes')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (submission_id, ballot_id)
);

CREATE INDEX IF NOT EXISTS idx_reactions_submission ON reactions(submission_id);
CREATE INDEX IF NOT EXISTS idx_reactions_ballot ON reactions(ballot_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires_at);

CREATE TABLE IF NOT EXISTS cache_meta (
  key TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  last_kv_write_at INTEGER NOT NULL DEFAULT 0
);
