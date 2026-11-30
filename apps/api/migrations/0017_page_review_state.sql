-- The review state the apps show per page, kept on files so the book status
-- reads it with the page instead of reading page_reviews.
--   review_status        outcome of the page's latest review try
--                        (page_reviews.status); NULL = never tried
--   reviewed_at          when a review last got through (applied or
--                        no_changes); NULL = never
--   review_words_added   word diff of that review (0 for no_changes)
--   review_words_removed
-- Written by review/apply.ts with the page_reviews row.
ALTER TABLE files ADD COLUMN review_status TEXT;
ALTER TABLE files ADD COLUMN reviewed_at INTEGER;
ALTER TABLE files ADD COLUMN review_words_added INTEGER;
ALTER TABLE files ADD COLUMN review_words_removed INTEGER;

-- The book status lists the book's queued pages (pending or in a batch) on
-- every call; this keeps that to the book's own queue rows.
CREATE INDEX idx_review_queue_book ON review_queue (book_id);

-- ---- Backfill (one-time) -----------------------------------------------------
-- Latest outcome per page, then the latest review that got through. Word
-- counts come from full-page reviews (page_reviews.edits holds
-- {words_added, words_removed}); older find-and-replace rows give NULL.
-- updated_at moves so the apps' delta refresh picks the pages up.
UPDATE files
   SET review_status = (
         SELECT p.status FROM page_reviews p
          WHERE p.file_id = files.file_id
          ORDER BY p.created_at DESC LIMIT 1),
       reviewed_at = (
         SELECT MAX(p.created_at) FROM page_reviews p
          WHERE p.file_id = files.file_id
            AND p.status IN ('applied', 'no_changes')),
       review_words_added = (
         SELECT json_extract(p.edits, '$.words_added') FROM page_reviews p
          WHERE p.file_id = files.file_id
            AND p.status IN ('applied', 'no_changes')
          ORDER BY p.created_at DESC LIMIT 1),
       review_words_removed = (
         SELECT json_extract(p.edits, '$.words_removed') FROM page_reviews p
          WHERE p.file_id = files.file_id
            AND p.status IN ('applied', 'no_changes')
          ORDER BY p.created_at DESC LIMIT 1),
       updated_at = MAX(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
 WHERE file_id IN (SELECT file_id FROM page_reviews);
