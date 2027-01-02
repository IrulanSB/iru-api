-- iru-api v5.2 starter video series seed: 1 owner-verified Siralim Ultimate
-- YouTube playlist. Additive seed on top of 0001..0006; idempotent via
-- INSERT OR IGNORE so re-runs never overwrite owner edits. Apply with:
--   npx wrangler d1 migrations apply ATLAS_DB --local
--   npx wrangler d1 migrations apply ATLAS_DB --remote   (manual owner action)

INSERT OR IGNORE INTO video_series (id, title, creator, creator_url, category, description, video_count, thumbnail_video_id, created_at, updated_at)
VALUES
  ('PL08liXPDp6Hmrt5gCIc0C16uXVkdVf8NJ', 'Siralim Ultimate (from Realm Depth 415 onwards)', 'Sisyphus Reborn', 'https://www.youtube.com/@aiqtidar', 'runs', '', 663, 'zp7FOENlm0g', '2027-01-02T00:00:00.000Z', '2027-01-02T00:00:00.000Z');
