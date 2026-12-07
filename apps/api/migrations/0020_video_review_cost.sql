-- A video's Opus review spend so far, kept on the row so the list and detail
-- show it without summing segment_reviews per request. Each billed segment
-- review adds its cost in the same batch that records it (review/applySegment.ts).
-- NULL until a segment review is billed.
ALTER TABLE videos ADD COLUMN review_cost_usd REAL;

UPDATE videos
   SET review_cost_usd = (SELECT SUM(cost_usd) FROM segment_reviews WHERE video_id = videos.id)
 WHERE EXISTS (SELECT 1 FROM segment_reviews WHERE video_id = videos.id AND cost_usd > 0);
