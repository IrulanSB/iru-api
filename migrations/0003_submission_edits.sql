-- iru-api Workstream D Phase 2: owned submissions + admin-reviewed edit revisions.
-- Additive migration on top of 0001_init.sql + 0002_accounts.sql; existing
-- tables/rows keep their data. D1/Wrangler tracks applied migrations in
-- d1_migrations so this file runs once, in order after 0001 and 0002. New
-- tables/indexes use IF NOT EXISTS; SQLite does not support
-- `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so the two ALTER statements below
-- are intentionally one-shot (do not re-run the raw SQL manually).
-- Apply with:
--   npx wrangler d1 migrations apply ATLAS_DB --local
--   npx wrangler d1 migrations apply ATLAS_DB --remote   (manual owner action)

-- Existing rows stay NULL = anonymous guest submission (not editable later).
ALTER TABLE submissions ADD COLUMN owner_user_id TEXT;
-- Normalized meta snapshot copied from a revision on in-place approval.
ALTER TABLE submissions ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_submissions_owner_user_id ON submissions(owner_user_id);

-- Owner-proposed edit revisions. Pending/in-review revisions never alter the
-- live submissions row or public feeds; approval copies content in place.
CREATE TABLE IF NOT EXISTS submission_revisions (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL,
  build_json TEXT NOT NULL,
  title TEXT NOT NULL,
  credit TEXT NOT NULL,
  era TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  strategy TEXT NOT NULL DEFAULT '',
  extras_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  build_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'in_review', 'needs_changes', 'approved', 'declined', 'superseded')),
  held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1)),
  filter_reason_codes TEXT NOT NULL DEFAULT '[]',
  reviewer_note TEXT,
  reviewer TEXT,
  reviewed_at TEXT,
  approved_at TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (submission_id, revision_number)
);

CREATE INDEX IF NOT EXISTS idx_submission_revisions_submission ON submission_revisions(submission_id);
CREATE INDEX IF NOT EXISTS idx_submission_revisions_status_created ON submission_revisions(status, created_at);
-- Enforce at most ONE open (pending/in_review) revision per submission.
CREATE UNIQUE INDEX IF NOT EXISTS idx_submission_revisions_one_open
  ON submission_revisions(submission_id)
  WHERE status IN ('pending', 'in_review');
