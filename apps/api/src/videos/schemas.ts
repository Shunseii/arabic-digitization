// The API shapes of lecture videos and their segments, and the rows they are
// read from. Times are epoch ms (created_at, ...) or ms from the start of the
// video (start_ms, end_ms, word_times).

import { Schema } from "effect";
import { parseStoredIndexes, parseStoredTimes, toAbsoluteMs } from "./align";

export const VideoStatus = Schema.Literals([
  "transcribing",
  "processing",
  "done",
  "failed",
]).annotate({
  description:
    "transcribing (ElevenLabs is working) -> processing (segments being built and indexed) -> done; failed: see error, then POST .../retry",
});

export const Chapter = Schema.Struct({
  start_ms: Schema.Int,
  title: Schema.String,
});

export const Video = Schema.Struct({
  id: Schema.String,
  youtube_id: Schema.String,
  url: Schema.String,
  title: Schema.String,
  channel: Schema.NullOr(Schema.String),
  duration_ms: Schema.Int,
  published_at: Schema.NullOr(Schema.Int),
  status: VideoStatus,
  error: Schema.NullOr(Schema.String),
  work_id: Schema.NullOr(Schema.String),
  segment_count: Schema.Int,
  word_count: Schema.Int,
  review_enabled: Schema.Boolean.annotate({
    description:
      "Opus review on (the default): the segments get a text-only correction in the next review batches",
  }),
  transcribe_cost_usd: Schema.NullOr(Schema.Number),
  review_cost_usd: Schema.NullOr(Schema.Number).annotate({
    description:
      "Opus review spend on the video's segments so far; null until one is billed",
  }),
  created_at: Schema.Int,
  updated_at: Schema.Int,
});

export const VideoDetail = Schema.Struct({
  ...Video.fields,
  chapters: Schema.NullOr(Schema.Array(Chapter)).annotate({
    description:
      "From the YouTube description (timestamped lines); null when it has none",
  }),
});

export const SegmentSummary = Schema.Struct({
  id: Schema.String.annotate({
    description: "Stable: never changes, even after edits and reviews",
  }),
  idx: Schema.Int.annotate({ description: "Position in the video, from 0" }),
  start_ms: Schema.Int,
  end_ms: Schema.Int,
  chapter_idx: Schema.NullOr(Schema.Int),
  speaker: Schema.NullOr(Schema.String),
  text: Schema.String,
  text_edited_at: Schema.NullOr(Schema.Int),
  review_status: Schema.NullOr(Schema.String),
  reviewed_at: Schema.NullOr(Schema.Int),
  review_words_added: Schema.NullOr(Schema.Int),
  review_words_removed: Schema.NullOr(Schema.Int),
  review_cost_usd: Schema.NullOr(Schema.Number),
  updated_at: Schema.Int,
});

export const Segment = Schema.Struct({
  ...SegmentSummary.fields,
  word_times: Schema.Array(Schema.Int).annotate({
    description:
      "[start0, end0, start1, end1, ...] in ms from the start of the video; word i of text.trim().split(/\\s+/) is pair i",
  }),
  uncertain: Schema.Array(Schema.Int).annotate({
    description: "Indexes of words the speech model was unsure of",
  }),
});

export const QueuedSegment = Schema.Struct({
  segment_id: Schema.String,
  in_review: Schema.Boolean,
});

export const VIDEO_COLUMNS =
  "id, youtube_id, url, title, channel, duration_ms, published_at, status, error, work_id, segment_count, word_count, review_enabled, transcribe_cost_usd, review_cost_usd, created_at, updated_at";

export type VideoRow = Omit<typeof Video.Type, "review_enabled"> & {
  review_enabled: number;
};

// Field by field: responses are not re-encoded, so a spread row would leak
// any other column it carries.
export const toVideo = (row: VideoRow): typeof Video.Type => ({
  id: row.id,
  youtube_id: row.youtube_id,
  url: row.url,
  title: row.title,
  channel: row.channel,
  duration_ms: row.duration_ms,
  published_at: row.published_at,
  status: row.status,
  error: row.error,
  work_id: row.work_id,
  segment_count: row.segment_count,
  word_count: row.word_count,
  review_enabled: row.review_enabled === 1,
  transcribe_cost_usd: row.transcribe_cost_usd,
  review_cost_usd: row.review_cost_usd,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const toVideoDetail = (
  row: VideoRow & { chapters: string | null },
): typeof VideoDetail.Type => ({
  ...toVideo(row),
  chapters: row.chapters
    ? (JSON.parse(row.chapters) as (typeof Chapter.Type)[])
    : null,
});

export const SEGMENT_SUMMARY_COLUMNS =
  "id, idx, start_ms, end_ms, chapter_idx, speaker, text, text_edited_at, review_status, reviewed_at, review_words_added, review_words_removed, review_cost_usd, updated_at";

export const SEGMENT_COLUMNS = `${SEGMENT_SUMMARY_COLUMNS}, word_times, uncertain`;

export type SegmentRow = typeof SegmentSummary.Type & {
  word_times: string;
  uncertain: string | null;
};

export const toSegment = ({
  word_times,
  uncertain,
  ...row
}: SegmentRow): typeof Segment.Type => ({
  ...row,
  word_times: toAbsoluteMs({
    startMs: row.start_ms,
    times: parseStoredTimes(word_times),
  }),
  uncertain: parseStoredIndexes(uncertain),
});

// Longest video accepted (ElevenLabs bills per hour of audio).
export const MAX_VIDEO_MS = 4 * 60 * 60 * 1000;
