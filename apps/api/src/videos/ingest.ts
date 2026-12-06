// The work inside each step of the video ingest Workflow (videos/workflow.ts),
// as Effect programs over the app's services so tests can run them on fakes.
//
//   transcribe   ElevenLabs transcribes the video (one synchronous call);
//                the raw response goes to R2 unparsed, and only the start of
//                its words array and a few scalars are located (native byte
//                search). A retry, or POST .../retry after a later failure,
//                reuses the stored response instead of paying again.
//   segment-N    one 128 KB slice of the stored words: parsed, segmented
//                (carrying the open segment to the next step) and inserted.
//   index-N      40 segments at a time into Meilisearch.
//   finish       status done, counts, and the segments queued for review.
//
// Every step is safe to retry: segments are inserted with INSERT OR IGNORE
// on (video_id, idx) (and only while the video exists, so deleting it
// mid-ingest leaves no segments behind), and the segmenter's input for a step is the previous
// step's stored result, so a retry rebuilds the same segments.

import { Effect } from "effect";
import { BadResponse, type StorageError } from "../effect/errors";
import {
  Bucket,
  Database,
  SegmentSearch,
  type Statement,
  statement,
  type TransportError,
  VideoSources,
  WallClock,
} from "../effect/services";
import { transcribeCostUsd } from "../lib/cost";
import { addSpend, spendDay } from "../lib/spend";
import { segmentDocs } from "./search";
import {
  initialSegmenterState,
  type SegmenterState,
  type SegmentRecord,
  segmentWords,
  toRecord,
  toWords,
} from "./segment";
import { ELEVENLABS_MODEL } from "./sources";
import { locateTranscript, readWordSlice } from "./transcript";
import { watchUrl } from "./youtube";

// About 550 spoken words of raw JSON: parsing and segmenting a slice takes
// ~2 ms, well inside the Free plan's 10 ms per step.
export const SLICE_BYTES = 128 * 1024;
// A slice that holds no whole word object (never with real data) is read
// again, larger, up to this.
const MAX_SLICE_BYTES = 1024 * 1024;
export const INDEX_SEGMENTS_PER_STEP = 40;

export const videoKeys = (videoId: string) => ({
  transcript: `videos/${videoId}/transcript.json`,
});

interface ChapterJson {
  start_ms: number;
}

const chapterStarts = (chapters: string | null): number[] => {
  if (!chapters) return [];
  const parsed = JSON.parse(chapters) as ChapterJson[];
  return parsed.map((chapter) => chapter.start_ms);
};

// ---- transcribe ----------------------------------------------------------------

export interface Transcribed {
  wordsOffset: number;
  totalBytes: number;
  chapterStartsMs: number[];
}

interface VideoRow {
  youtube_id: string;
  chapters: string | null;
  transcript_key: string | null;
}

const NO_USAGE = { inputTokens: null, outputTokens: null };

// Null when the video was deleted while waiting.
export function transcribeVideo(
  videoId: string,
): Effect.Effect<
  Transcribed | null,
  StorageError | TransportError,
  Database | Bucket | VideoSources | WallClock
> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const bucket = yield* Bucket;
    const sources = yield* VideoSources;
    const clock = yield* WallClock;
    const video = yield* db.first<VideoRow>(
      statement(
        "SELECT youtube_id, chapters, transcript_key FROM videos WHERE id = ?",
        [videoId],
      ),
    );
    if (!video) return null;
    const key = videoKeys(videoId).transcript;

    const stored = video.transcript_key
      ? yield* bucket.getBytes(video.transcript_key)
      : null;
    let bytes = stored?.bytes ?? null;
    const fresh = bytes === null;
    if (!bytes) {
      yield* db.run(
        statement(
          "UPDATE videos SET status = 'transcribing', error = NULL, updated_at = ? WHERE id = ?",
          [clock.now(), videoId],
        ),
      );
      bytes = yield* sources.transcribe({
        sourceUrl: watchUrl(video.youtube_id),
      });
      yield* bucket.putBytes({
        key,
        bytes,
        contentType: "application/json",
      });
    }
    const layout = locateTranscript(bytes);
    if (!layout) {
      return yield* new BadResponse({
        provider: "elevenlabs",
        detail: "the transcript has no words array",
        usage: NO_USAGE,
      });
    }

    const at = clock.now();
    const cost = transcribeCostUsd(layout.audioDurationSecs ?? 0);
    const billed: Statement[] = fresh
      ? [
          addSpend({
            row: {
              day: spendDay(at),
              bookId: videoId,
              kind: "transcribe",
              model: ELEVENLABS_MODEL,
              costUsd: cost,
              inputTokens: 0,
              outputTokens: 0,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
              calls: 1,
              pages: 0,
            },
          }),
        ]
      : [];
    yield* db.batch([
      ...billed,
      statement(
        `UPDATE videos
            SET status = 'processing', error = NULL, transcript_key = ?,
                transcription_id = COALESCE(?, transcription_id),
                transcribe_cost_usd = CASE WHEN ? THEN COALESCE(transcribe_cost_usd, 0) + ?
                                           ELSE transcribe_cost_usd END,
                updated_at = ?
          WHERE id = ?`,
        [key, layout.transcriptionId, fresh ? 1 : 0, cost, at, videoId],
      ),
    ]);
    return {
      wordsOffset: layout.wordsOffset,
      totalBytes: layout.totalBytes,
      chapterStartsMs: chapterStarts(video.chapters),
    };
  });
}

// ---- segment ----------------------------------------------------------------------

export interface SegmentedSlice {
  offset: number;
  state: SegmenterState;
  done: boolean;
  segments: number;
  words: number;
}

const insertSegment = ({
  videoId,
  record,
  at,
}: {
  videoId: string;
  record: SegmentRecord;
  at: number;
}): Statement =>
  statement(
    `INSERT OR IGNORE INTO video_segments
       (id, video_id, idx, start_ms, end_ms, chapter_idx, speaker, text,
        word_times, uncertain, updated_at)
     SELECT ?, id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM videos WHERE id = ?`,
    [
      crypto.randomUUID(),
      record.idx,
      record.startMs,
      record.endMs,
      record.chapterIdx,
      record.speaker,
      record.text,
      JSON.stringify(record.wordTimes),
      record.uncertain.length > 0 ? JSON.stringify(record.uncertain) : null,
      at,
      videoId,
    ],
  );

export function segmentSlice({
  videoId,
  offset,
  totalBytes,
  state,
  chapterStartsMs,
}: {
  videoId: string;
  offset: number;
  totalBytes: number;
  state: SegmenterState | null;
  chapterStartsMs: readonly number[];
}): Effect.Effect<SegmentedSlice, StorageError, Database | Bucket | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const bucket = yield* Bucket;
    const clock = yield* WallClock;
    const key = videoKeys(videoId).transcript;

    let length = SLICE_BYTES;
    let slice = readWordSlice(new Uint8Array());
    for (;;) {
      const bytes =
        (yield* bucket.getRange({ key, offset, length })) ?? new Uint8Array();
      slice = readWordSlice(bytes);
      const reachedEnd = offset + bytes.length >= totalBytes;
      if (slice.consumed > 0 || slice.ended || reachedEnd) break;
      if (length >= MAX_SLICE_BYTES) break;
      length *= 2;
    }
    const next = offset + slice.consumed;
    const done = slice.ended || slice.consumed === 0 || next >= totalBytes;
    const words = toWords(slice.words);
    const step = segmentWords({
      state: state ?? initialSegmenterState(),
      words,
      chapterStartsMs,
      final: done,
    });
    const records = step.segments.map(toRecord);
    const at = clock.now();
    yield* db.batch(
      records.map((record) => insertSegment({ videoId, record, at })),
    );
    return {
      offset: next,
      state: step.state,
      done,
      segments: records.length,
      words: words.length,
    };
  });
}

// ---- index ------------------------------------------------------------------------

// Index the next segments from `fromIdx`; the index to continue from, or
// null when the video is done.
export function indexSegmentsFrom({
  videoId,
  fromIdx,
}: {
  videoId: string;
  fromIdx: number;
}): Effect.Effect<
  number | null,
  StorageError | TransportError,
  Database | SegmentSearch
> {
  return Effect.gen(function* () {
    const search = yield* SegmentSearch;
    const docs = yield* segmentDocs({
      videoId,
      fromIdx,
      limit: INDEX_SEGMENTS_PER_STEP,
    });
    yield* search.upsert(docs);
    const indexes = new Set(docs.map((doc) => doc.segment_idx));
    if (indexes.size < INDEX_SEGMENTS_PER_STEP) return null;
    return Math.max(...indexes) + 1;
  });
}

// ---- finish -----------------------------------------------------------------------

// The video is done: its counts, and its segments queued for the Opus review
// when the video has review on (the default). Hand-edited or already
// reviewed segments are left out, so finishing again queues nothing new.
export function finishVideo({
  videoId,
  segments,
  words,
}: {
  videoId: string;
  segments: number;
  words: number;
}): Effect.Effect<void, StorageError, Database | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const clock = yield* WallClock;
    const at = clock.now();
    yield* db.batch([
      statement(
        `UPDATE videos SET status = 'done', error = NULL, segment_count = ?, word_count = ?,
                updated_at = ?
          WHERE id = ?`,
        [segments, words, at, videoId],
      ),
      statement(
        `INSERT OR IGNORE INTO segment_review_queue (segment_id, video_id, queued_at)
         SELECT s.id, s.video_id, ? FROM video_segments s JOIN videos v ON v.id = s.video_id
          WHERE s.video_id = ? AND v.review_enabled = 1
            AND s.text_edited_at IS NULL AND s.reviewed_at IS NULL`,
        [at, videoId],
      ),
    ]);
  });
}

export function failVideo({
  videoId,
  error,
}: {
  videoId: string;
  error: string;
}): Effect.Effect<void, StorageError, Database | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const clock = yield* WallClock;
    yield* db.run(
      statement(
        "UPDATE videos SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
        [error.slice(0, 500), clock.now(), videoId],
      ),
    );
  });
}
