-- Migration number: 0018 	 2026-12-06

-- Lecture videos (YouTube), transcribed by ElevenLabs Scribe into segments of
-- whole sentences (src/videos/). Only text, the link, metadata and timestamps
-- are kept, never audio or video.

-- One row per YouTube video. status: transcribing (ElevenLabs is working),
-- processing (segments being built and indexed), done, failed (error says
-- why; POST /api/videos/:id/retry starts it again). chapters is JSON
-- [{start_ms, title}] parsed from the description, or NULL. transcript_key is
-- the raw ElevenLabs response in R2, kept so a failed processing step can
-- resume without paying for another transcription. review_enabled defaults
-- on: a new video's segments go to the Opus review.
CREATE TABLE videos (
  id                  TEXT PRIMARY KEY,
  youtube_id          TEXT NOT NULL,
  url                 TEXT NOT NULL,
  title               TEXT NOT NULL,
  channel             TEXT,
  duration_ms         INTEGER NOT NULL,
  published_at        INTEGER,
  chapters            TEXT,
  status              TEXT NOT NULL CHECK (status IN (
                        'transcribing', 'processing', 'done', 'failed')),
  error               TEXT,
  transcription_id    TEXT,
  transcript_key      TEXT,
  segment_count       INTEGER NOT NULL DEFAULT 0,
  word_count          INTEGER NOT NULL DEFAULT 0,
  review_enabled      INTEGER NOT NULL DEFAULT 1,
  work_id             TEXT REFERENCES works(id),
  transcribe_cost_usd REAL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

-- A video can be added once (POST /api/videos answers 409 with its id).
CREATE UNIQUE INDEX idx_videos_youtube ON videos (youtube_id);
CREATE INDEX idx_videos_work ON videos (work_id);

-- A video's transcript, in segments of whole sentences (about 30-90 s, never
-- across a chapter start). A segment's id never changes and its boundaries
-- are fixed once written; edits and reviews change only its text, word
-- timings and review fields.
--   text        the words joined by single spaces; punctuation stays on its
--               word. text.trim().split(/\s+/) has exactly one item per pair
--               in word_times.
--   word_times  JSON [start0, end0, start1, end1, ...], centiseconds relative
--               to start_ms (the API returns absolute ms)
--   uncertain   JSON word indexes the speech model was unsure of (review hints)
--   speaker     the speaker heard longest in the segment (diarization id)
-- Review and edit fields mirror files (migrations 0006, 0014, 0017).
-- WITHOUT ROWID: the id is the table; the (video_id, idx) index serves the
-- transcript order and makes a retried insert a no-op.
CREATE TABLE video_segments (
  id                   TEXT PRIMARY KEY,
  video_id             TEXT NOT NULL,
  idx                  INTEGER NOT NULL,
  start_ms             INTEGER NOT NULL,
  end_ms               INTEGER NOT NULL,
  chapter_idx          INTEGER,
  speaker              TEXT,
  text                 TEXT NOT NULL,
  word_times           TEXT NOT NULL,
  uncertain            TEXT,
  text_edited_at       INTEGER,
  review_status        TEXT,
  reviewed_at          INTEGER,
  review_words_added   INTEGER,
  review_words_removed INTEGER,
  review_cost_usd      REAL,
  updated_at           INTEGER NOT NULL
) WITHOUT ROWID;

CREATE UNIQUE INDEX idx_video_segments_order ON video_segments (video_id, idx);

-- One row per change to a segment's text: what it was just before (text,
-- timings and uncertain words, inline: a segment is a few KB).
CREATE TABLE segment_revisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  segment_id     TEXT NOT NULL,
  video_id       TEXT NOT NULL,
  change         TEXT NOT NULL CHECK (change IN ('edit', 'review')),
  model          TEXT,
  note           TEXT,
  prev_text      TEXT NOT NULL,
  prev_times     TEXT NOT NULL,
  prev_uncertain TEXT,
  created_at     INTEGER NOT NULL
);

CREATE INDEX idx_segment_revisions_segment ON segment_revisions (segment_id, created_at);

-- Segments waiting for the Opus review: review_queue's twin. The same review
-- Workflow claims from both (up to 100 pages and 300 segments per batch);
-- separate tables keep every page query reading exactly what it did.
CREATE TABLE segment_review_queue (
  segment_id  TEXT PRIMARY KEY,
  video_id    TEXT NOT NULL,
  queued_at   INTEGER NOT NULL,
  instance_id TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  requested   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX idx_segment_review_queue_video ON segment_review_queue (video_id);

-- One row per reviewed segment per batch: page_reviews' twin, with the word
-- diff in columns. status as in page_reviews.
CREATE TABLE segment_reviews (
  segment_id                  TEXT NOT NULL,
  batch_id                    TEXT NOT NULL,
  video_id                    TEXT NOT NULL,
  created_at                  INTEGER NOT NULL,
  model                       TEXT NOT NULL,
  effort                      TEXT NOT NULL,
  attempt                     INTEGER NOT NULL DEFAULT 0,
  status                      TEXT NOT NULL CHECK (status IN (
                                'applied', 'no_changes', 'skipped_hand_edited',
                                'stale', 'conflict', 'page_gone', 'invalid_output',
                                'refused', 'errored', 'expired', 'canceled',
                                'failed')),
  error_type                  TEXT,
  error                       TEXT,
  words_added                 INTEGER NOT NULL DEFAULT 0,
  words_removed               INTEGER NOT NULL DEFAULT 0,
  words_total                 INTEGER NOT NULL DEFAULT 0,
  input_tokens                INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens               INTEGER NOT NULL DEFAULT 0,
  cost_usd                    REAL NOT NULL DEFAULT 0,
  revision_id                 INTEGER,
  PRIMARY KEY (segment_id, batch_id)
) WITHOUT ROWID;

CREATE INDEX idx_segment_reviews_created ON segment_reviews (created_at);

-- A batch's segments, beside its pages (`pages` keeps counting pages only).
ALTER TABLE review_batches ADD COLUMN segments INTEGER NOT NULL DEFAULT 0;

-- spend_daily.kind gains 'transcribe' (ElevenLabs, one row per video and
-- day; book_id holds the video id). SQLite can't alter a CHECK constraint,
-- so the table is rebuilt with every row kept.
CREATE TABLE spend_daily_new (
  day                         TEXT NOT NULL,
  book_id                     TEXT NOT NULL,
  kind                        TEXT NOT NULL CHECK (kind IN ('ocr', 'review', 'transcribe')),
  model                       TEXT NOT NULL,
  cost_usd                    REAL NOT NULL DEFAULT 0,
  input_tokens                INTEGER NOT NULL DEFAULT 0,
  output_tokens               INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens     INTEGER NOT NULL DEFAULT 0,
  calls                       INTEGER NOT NULL DEFAULT 0,
  pages                       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, book_id, kind, model)
) WITHOUT ROWID;
INSERT INTO spend_daily_new
  SELECT day, book_id, kind, model, cost_usd, input_tokens, output_tokens,
         cache_creation_input_tokens, cache_read_input_tokens, calls, pages
    FROM spend_daily;
DROP TABLE spend_daily;
ALTER TABLE spend_daily_new RENAME TO spend_daily;
CREATE INDEX idx_spend_daily_book ON spend_daily (book_id, kind);
