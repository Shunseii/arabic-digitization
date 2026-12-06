-- Migration number: 0019 	 2026-12-06

-- The review Workflow reads both review queues by instance id about ten
-- times per batch (claim the oldest waiting rows, read its claim back, drop,
-- release, count what's waiting), and each read scanned every waiting row.
-- These indexes find a claim's rows, or the oldest unclaimed ones
-- (instance_id IS NULL), directly and already in queue order. One extra
-- written row per queued item.
CREATE INDEX idx_review_queue_instance ON review_queue (instance_id, queued_at);
CREATE INDEX idx_segment_review_queue_instance ON segment_review_queue (instance_id, queued_at);
