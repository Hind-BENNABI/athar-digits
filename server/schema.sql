PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS participants (
  id            TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
);

-- One row per successfully stored digit. A participant's Dhikr score is
-- COUNT(*) of their rows here, so score and saved data can never drift apart.
CREATE TABLE IF NOT EXISTS submissions (
  id             TEXT PRIMARY KEY,               -- client-generated UUID (makes retries idempotent)
  participant_id TEXT NOT NULL REFERENCES participants(id),
  target_digit   INTEGER NOT NULL CHECK (target_digit BETWEEN 0 AND 9),
  image_path     TEXT NOT NULL UNIQUE,           -- relative to DATA_DIR, e.g. images/7/<id>.png
  image_sha256   TEXT NOT NULL,
  width          INTEGER NOT NULL,
  height         INTEGER NOT NULL,
  stroke_count   INTEGER,
  draw_ms        INTEGER,
  pointer_type   TEXT,
  user_agent     TEXT,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_submissions_participant ON submissions(participant_id);
CREATE INDEX IF NOT EXISTS idx_submissions_digit ON submissions(target_digit);
