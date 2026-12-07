// The work inside each step of the review Workflow (review/workflow.ts), as
// Effect programs over the app's services so tests can run them on fakes.
//
// Each step makes one or two service calls and returns only ids, keys and
// counts. Every step is safe to retry: claims are by instance id, R2 objects
// are written under fixed keys, and applying a review skips a page or
// segment it has already recorded.

import { Effect } from "effect";
import { failedReviewApply } from "../dlq";
import type { StorageError } from "../effect/errors";
import {
  AnthropicBatches,
  type BatchCounts,
  Bucket,
  Database,
  type PageIndexer,
  ScanLinks,
  type SegmentSearch,
  statement,
  type TransportError,
  WallClock,
} from "../effect/services";
import { REVIEW_MODEL } from "../lib/cost";
import { sha256Hex } from "../lib/ocrRuns";
import { parseStoredIndexes, splitWords } from "../videos/align";
import { applyReview } from "./apply";
import { applySegmentReview } from "./applySegment";
import {
  DEFAULT_REVIEW_EFFORT,
  isValidCustomId,
  REVIEW_EFFORTS,
  type ReviewApplyMessage,
  type ReviewEffort,
  reviewCustomId,
} from "./message";
import { reviewRequestParams } from "./prompt";
import {
  firstSentence,
  lastSentence,
  SEGMENT_REVIEW_EFFORT,
  segmentReviewRequestParams,
} from "./segmentPrompt";

// Pages per batch. Keeps a batch's results (a few KB per page) small enough
// to index in one step, and bounds what one batch can spend (~$6 at medium
// effort on older OCR text).
export const REVIEW_BATCH_PAGES = 100;
// Lecture video segments per batch, on top of the pages: a segment is a short
// text-only request, so a 2-hour lecture (~100 segments) fits one batch.
export const REVIEW_BATCH_SEGMENTS = 300;
// Segments per prepare step: their text is in D1, so no R2 read or signing,
// but each request carries the segment prompt and its neighbours' sentences.
export const PREPARE_CHUNK_SEGMENTS = 50;
// Pages read, signed and serialized per prepare step, to stay well inside the
// Free plan's 10 ms CPU per step.
export const PREPARE_CHUNK_PAGES = 25;
// The scan link must outlive the batch: Anthropic fetches the image when it
// processes the request, up to 24 hours after submission.
export const REVIEW_SCAN_LINK_TTL_SECONDS = 48 * 60 * 60;

export const reviewKeys = (instanceId: string) => {
  const base = `reviews/${instanceId}`;
  return {
    part: (index: number) => `${base}/requests-${index}.json`,
    manifest: (index: number) => `${base}/manifest-${index}.json`,
    results: `${base}/results.jsonl`,
  };
};

// ---- select ------------------------------------------------------------------

export interface Claimed {
  fileIds: string[];
  segmentIds: string[];
}

// The select step's result. Instances started before segments existed stored
// a bare list of page ids, which a replay hands back as it was.
export const normalizeClaimed = (claimed: Claimed | string[]): Claimed =>
  Array.isArray(claimed) ? { fileIds: claimed, segmentIds: [] } : claimed;

// Claim up to REVIEW_BATCH_PAGES waiting pages and REVIEW_BATCH_SEGMENTS
// waiting video segments for this instance and open its review_batches row
// (stage 'preparing'). A retry returns what the first attempt claimed
// instead of claiming more.
export function claimItems(
  instanceId: string,
): Effect.Effect<Claimed, StorageError, Database | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const clock = yield* WallClock;
    const claimedPages = statement(
      "SELECT file_id FROM review_queue WHERE instance_id = ? ORDER BY queued_at, file_id",
      [instanceId],
    );
    const claimedSegments = statement(
      "SELECT segment_id FROM segment_review_queue WHERE instance_id = ? ORDER BY queued_at, segment_id",
      [instanceId],
    );
    const read = () =>
      Effect.all([
        db.all<{ file_id: string }>(claimedPages),
        db.all<{ segment_id: string }>(claimedSegments),
      ]).pipe(
        Effect.map(([pages, segments]) => ({
          fileIds: pages.map((r) => r.file_id),
          segmentIds: segments.map((r) => r.segment_id),
        })),
      );
    let claimed = yield* read();
    if (claimed.fileIds.length === 0 && claimed.segmentIds.length === 0) {
      yield* db.batch([
        statement(
          `UPDATE review_queue SET instance_id = ?
            WHERE file_id IN (SELECT file_id FROM review_queue
                               WHERE instance_id IS NULL
                               ORDER BY queued_at, file_id LIMIT ?)`,
          [instanceId, REVIEW_BATCH_PAGES],
        ),
        statement(
          `UPDATE segment_review_queue SET instance_id = ?
            WHERE segment_id IN (SELECT segment_id FROM segment_review_queue
                                  WHERE instance_id IS NULL
                                  ORDER BY queued_at, segment_id LIMIT ?)`,
          [instanceId, REVIEW_BATCH_SEGMENTS],
        ),
      ]);
      claimed = yield* read();
    }
    if (claimed.fileIds.length > 0 || claimed.segmentIds.length > 0) {
      yield* db.run(
        statement(
          `INSERT OR IGNORE INTO review_batches (instance_id, created_at, model, pages, segments, stage)
           VALUES (?, ?, ?, ?, ?, 'preparing')`,
          [
            instanceId,
            clock.now(),
            REVIEW_MODEL,
            claimed.fileIds.length,
            claimed.segmentIds.length,
          ],
        ),
      );
    }
    return claimed;
  });
}

// claimItems, for the pages only.
export const claimPages = (
  instanceId: string,
): Effect.Effect<string[], StorageError, Database | WallClock> =>
  claimItems(instanceId).pipe(Effect.map((claimed) => claimed.fileIds));

// Moves the instance's review_batches row to a stage that ends it early.
export function endBatch({
  instanceId,
  stage,
  error = null,
}: {
  instanceId: string;
  stage: "empty" | "failed";
  error?: string | null;
}): Effect.Effect<void, StorageError, Database | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const clock = yield* WallClock;
    yield* db.run(
      statement(
        "UPDATE review_batches SET stage = ?, error = ?, ended_at = ? WHERE instance_id = ?",
        [stage, error?.slice(0, 500) ?? null, clock.now(), instanceId],
      ),
    );
  });
}

// ---- prepare -------------------------------------------------------------------

// A page, or with target 'segment' a lecture video segment (fileId is then
// the segment id and bookId the video id).
export interface ManifestEntry {
  target?: "segment";
  fileId: string;
  bookId: string;
  effort: ReviewEffort;
  textSha: string;
  attempt: number;
  requested: boolean;
}

export interface PreparedPart {
  pages: number;
  // Absent in results stored before segments existed.
  segments?: number;
  dropped: number;
}

interface CandidateRow {
  file_id: string;
  book_id: string;
  state: string;
  text_key: string | null;
  text_edited_at: number | null;
  ocr_instructions: string | null;
  review_enabled: number;
  review_effort: string | null;
  attempts: number | null;
  requested: number | null;
}

const effortOf = (value: string | null): ReviewEffort =>
  REVIEW_EFFORTS.find((effort) => effort === value) ?? DEFAULT_REVIEW_EFFORT;

// Build the batch requests for one chunk of the claimed pages and store them
// in R2 as a fragment of the request JSON (requests joined by commas), with a
// manifest of what was sent. Pages that are no longer eligible (gone, not
// done, hand-edited, blank, or their book opted out) leave the queue here and
// are not sent.
export function preparePart({
  instanceId,
  index,
  fileIds,
}: {
  instanceId: string;
  index: number;
  fileIds: readonly string[];
}): Effect.Effect<PreparedPart, StorageError, Database | Bucket | ScanLinks> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const bucket = yield* Bucket;
    const scanLinks = yield* ScanLinks;
    const keys = reviewKeys(instanceId);

    const rows = yield* db.all<CandidateRow>(
      statement(
        `SELECT f.file_id, f.book_id, f.state, f.text_key, f.text_edited_at,
                b.ocr_instructions, b.review_enabled, b.review_effort, q.attempts, q.requested
           FROM files f JOIN books b ON b.id = f.book_id
           LEFT JOIN review_queue q ON q.file_id = f.file_id
          WHERE f.file_id IN (${fileIds.map(() => "?").join(", ")})`,
        fileIds,
      ),
    );
    const requests: string[] = [];
    const manifest: ManifestEntry[] = [];
    for (const row of rows) {
      const eligible =
        row.state === "done" &&
        row.text_key !== null &&
        row.text_edited_at === null &&
        (row.review_enabled === 1 || row.requested === 1) &&
        isValidCustomId(reviewCustomId({ instanceId, fileId: row.file_id }));
      const text =
        eligible && row.text_key ? yield* bucket.getText(row.text_key) : null;
      if (!text) continue;
      const effort = effortOf(row.review_effort);
      const imageUrl = yield* scanLinks.urlFor({
        fileId: row.file_id,
        ttlSeconds: REVIEW_SCAN_LINK_TTL_SECONDS,
      });
      requests.push(
        JSON.stringify({
          custom_id: reviewCustomId({ instanceId, fileId: row.file_id }),
          params: reviewRequestParams({
            text,
            imageUrl,
            bookInstructions: row.ocr_instructions?.trim() || null,
            effort,
          }),
        }),
      );
      manifest.push({
        fileId: row.file_id,
        bookId: row.book_id,
        effort,
        textSha: yield* Effect.promise(() => sha256Hex(text)),
        attempt: row.attempts ?? 0,
        requested: row.requested === 1,
      });
    }

    const sent = new Set(manifest.map((entry) => entry.fileId));
    const dropped = fileIds.filter((id) => !sent.has(id));
    if (dropped.length > 0) {
      yield* db.run(
        statement(
          `DELETE FROM review_queue WHERE instance_id = ? AND file_id IN (${dropped.map(() => "?").join(", ")})`,
          [instanceId, ...dropped],
        ),
      );
    }
    yield* bucket.putText({ key: keys.part(index), text: requests.join(",") });
    yield* bucket.putText({
      key: keys.manifest(index),
      text: JSON.stringify(manifest),
    });
    return { pages: manifest.length, dropped: dropped.length };
  });
}

interface SegmentCandidateRow {
  id: string;
  video_id: string;
  idx: number;
  text: string;
  uncertain: string | null;
  text_edited_at: number | null;
  chapter_idx: number | null;
  video_title: string;
  chapters: string | null;
  review_enabled: number;
  attempts: number | null;
  requested: number | null;
}

const chapterTitle = ({
  chapters,
  index,
}: {
  chapters: string | null;
  index: number | null;
}): string | null => {
  if (!chapters || index === null) return null;
  const parsed = JSON.parse(chapters) as { title: string }[];
  return parsed[index]?.title || null;
};

// Build the requests for one chunk of the claimed segments, like preparePart
// does for pages: text only, with the uncertain words as hints and the
// sentence before and after as context. Segments no longer eligible (gone,
// hand-edited, empty, or their video's review switched off) leave the queue.
export function prepareSegmentPart({
  instanceId,
  index,
  segmentIds,
}: {
  instanceId: string;
  index: number;
  segmentIds: readonly string[];
}): Effect.Effect<PreparedPart, StorageError, Database | Bucket> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const bucket = yield* Bucket;
    const keys = reviewKeys(instanceId);
    const placeholders = segmentIds.map(() => "?").join(", ");
    const rows = yield* db.all<SegmentCandidateRow>(
      statement(
        `SELECT s.id, s.video_id, s.idx, s.text, s.uncertain, s.text_edited_at, s.chapter_idx,
                v.title AS video_title, v.chapters, v.review_enabled, q.attempts, q.requested
           FROM video_segments s JOIN videos v ON v.id = s.video_id
           LEFT JOIN segment_review_queue q ON q.segment_id = s.id
          WHERE s.id IN (${placeholders})`,
        [...segmentIds],
      ),
    );
    const eligible = rows.filter(
      (row) =>
        row.text.trim() !== "" &&
        row.text_edited_at === null &&
        (row.review_enabled === 1 || row.requested === 1) &&
        isValidCustomId(reviewCustomId({ instanceId, fileId: row.id })),
    );
    const neighbours = new Map<string, string>();
    if (eligible.length > 0) {
      const wanted = eligible.flatMap((row) => [
        [row.video_id, row.idx - 1],
        [row.video_id, row.idx + 1],
      ]);
      const found = yield* db.all<{
        video_id: string;
        idx: number;
        text: string;
      }>(
        statement(
          `SELECT video_id, idx, text FROM video_segments
            WHERE (video_id, idx) IN (VALUES ${wanted.map(() => "(?, ?)").join(", ")})`,
          wanted.flat(),
        ),
      );
      for (const row of found) {
        neighbours.set(`${row.video_id}:${row.idx}`, row.text);
      }
    }

    const requests: string[] = [];
    const manifest: ManifestEntry[] = [];
    for (const row of eligible) {
      const uncertain = parseStoredIndexes(row.uncertain);
      const words = uncertain.length > 0 ? splitWords(row.text) : [];
      const uncertainWords = [
        ...new Set(
          uncertain.flatMap((i) => {
            const word = words[i];
            return word ? [word] : [];
          }),
        ),
      ];
      const before = neighbours.get(`${row.video_id}:${row.idx - 1}`);
      const after = neighbours.get(`${row.video_id}:${row.idx + 1}`);
      requests.push(
        JSON.stringify({
          custom_id: reviewCustomId({ instanceId, fileId: row.id }),
          params: segmentReviewRequestParams({
            text: row.text,
            uncertainWords,
            videoTitle: row.video_title,
            chapterTitle: chapterTitle({
              chapters: row.chapters,
              index: row.chapter_idx,
            }),
            before: before ? lastSentence(before) : null,
            after: after ? firstSentence(after) : null,
          }),
        }),
      );
      manifest.push({
        target: "segment",
        fileId: row.id,
        bookId: row.video_id,
        effort: SEGMENT_REVIEW_EFFORT,
        textSha: yield* Effect.promise(() => sha256Hex(row.text)),
        attempt: row.attempts ?? 0,
        requested: row.requested === 1,
      });
    }

    const sent = new Set(manifest.map((entry) => entry.fileId));
    const dropped = segmentIds.filter((id) => !sent.has(id));
    if (dropped.length > 0) {
      yield* db.run(
        statement(
          `DELETE FROM segment_review_queue WHERE instance_id = ? AND segment_id IN (${dropped.map(() => "?").join(", ")})`,
          [instanceId, ...dropped],
        ),
      );
    }
    yield* bucket.putText({ key: keys.part(index), text: requests.join(",") });
    yield* bucket.putText({
      key: keys.manifest(index),
      text: JSON.stringify(manifest),
    });
    return { pages: 0, segments: manifest.length, dropped: dropped.length };
  });
}

// ---- submit ----------------------------------------------------------------------

// Clock skew allowed between our submit_attempted_at and Anthropic's
// created_at when matching a batch that a failed attempt may have created.
const ADOPT_SKEW_MS = 5 * 60 * 1000;
// A create returns within seconds; a batch created later than this after the
// attempt isn't the attempt's.
const ADOPT_WITHIN_MS = 10 * 60 * 1000;

export interface Submitted {
  batchId: string;
  submittedAt: number;
}

interface SubmitRow {
  stage: string;
  batch_id: string | null;
  submitted_at: number | null;
  submit_attempted_at: number | null;
}

// The batch a failed submit attempt created, if one can be found: created
// within minutes of that attempt, holding exactly `pages` requests, and not
// already another instance's batch. Creating a batch has no idempotency key,
// so this is a best guess; the results step proves ownership from the
// custom_ids before anything is applied (resultsAreOwn).
function findOwnBatch({
  attemptedAt,
  pages,
}: {
  attemptedAt: number;
  pages: number;
}): Effect.Effect<
  { id: string; createdAt: number } | null,
  StorageError | TransportError,
  AnthropicBatches | Database
> {
  return Effect.gen(function* () {
    const batches = yield* AnthropicBatches;
    const db = yield* Database;
    const candidates = (yield* batches.list()).filter(
      (batch) =>
        batch.createdAt > attemptedAt - ADOPT_SKEW_MS &&
        batch.createdAt < attemptedAt + ADOPT_WITHIN_MS &&
        batch.requests === pages,
    );
    if (candidates.length === 0) return null;
    const taken = new Set(
      (yield* db.all<{ batch_id: string }>(
        statement(
          `SELECT batch_id FROM review_batches WHERE batch_id IN (${candidates.map(() => "?").join(", ")})`,
          candidates.map((batch) => batch.id),
        ),
      )).map((row) => row.batch_id),
    );
    const own = candidates
      .filter((batch) => !taken.has(batch.id))
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    return own ?? null;
  });
}

const utf8 = new TextEncoder();
const BODY_START = utf8.encode('{"requests":[');
const BODY_END = utf8.encode("]}");
const BODY_COMMA = utf8.encode(",");

// The batch create body, spliced from the parts' UTF-8 bytes: the parts are a
// few MB for a full batch, and decoding them to a string and encoding the
// joined string again cost several ms of CPU.
export function batchBody(fragments: readonly Uint8Array[]): Uint8Array {
  const pieces = [
    BODY_START,
    ...fragments.flatMap((fragment, i) =>
      i === 0 ? [fragment] : [BODY_COMMA, fragment],
    ),
    BODY_END,
  ];
  const body = new Uint8Array(
    pieces.reduce((total, piece) => total + piece.length, 0),
  );
  let offset = 0;
  for (const piece of pieces) {
    body.set(piece, offset);
    offset += piece.length;
  }
  return body;
}

// Create the batch from the stored request fragments (spliced as bytes, never
// decoded or parsed) and put its id on the instance's row (stage 'processing'). Safe to
// retry: the row is marked 'submitting' before the create, so a retry knows
// an earlier attempt may have created a batch and adopts it instead of
// creating a second one.
export function submitBatch({
  instanceId,
  parts,
  pages,
  segments = 0,
}: {
  instanceId: string;
  parts: number;
  pages: number;
  segments?: number;
}): Effect.Effect<
  Submitted,
  StorageError | TransportError,
  Bucket | AnthropicBatches | Database | WallClock
> {
  return Effect.gen(function* () {
    const bucket = yield* Bucket;
    const batches = yield* AnthropicBatches;
    const db = yield* Database;
    const clock = yield* WallClock;

    const row = yield* db.first<SubmitRow>(
      statement(
        "SELECT stage, batch_id, submitted_at, submit_attempted_at FROM review_batches WHERE instance_id = ?",
        [instanceId],
      ),
    );
    if (row?.batch_id && row.submitted_at !== null) {
      return { batchId: row.batch_id, submittedAt: row.submitted_at };
    }
    if (row?.stage === "submitting" && row.submit_attempted_at !== null) {
      const own = yield* findOwnBatch({
        attemptedAt: row.submit_attempted_at,
        pages: pages + segments,
      });
      if (own) {
        yield* recordBatch({
          instanceId,
          batchId: own.id,
          pages,
          segments,
          submittedAt: own.createdAt,
        });
        return { batchId: own.id, submittedAt: own.createdAt };
      }
    }

    yield* db.run(
      statement(
        "UPDATE review_batches SET stage = 'submitting', submit_attempted_at = ? WHERE instance_id = ?",
        [clock.now(), instanceId],
      ),
    );
    const keys = reviewKeys(instanceId);
    const fragments: Uint8Array[] = [];
    for (let index = 0; index < parts; index++) {
      const fragment = yield* bucket.getBytes(keys.part(index));
      if (fragment && fragment.bytes.length > 0) fragments.push(fragment.bytes);
    }
    const batchId = yield* batches.create(batchBody(fragments));
    const submittedAt = clock.now();
    yield* recordBatch({ instanceId, batchId, pages, segments, submittedAt });
    return { batchId, submittedAt };
  });
}

// Puts the batch id on the instance's row (stage 'processing'). The
// submission time is what the poll loop's schedule and 26-hour cap count from.
export function recordBatch({
  batchId,
  instanceId,
  pages,
  segments = 0,
  submittedAt,
}: {
  batchId: string;
  instanceId: string;
  pages: number;
  segments?: number;
  submittedAt: number;
}): Effect.Effect<void, StorageError, Database> {
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.run(
      statement(
        `UPDATE review_batches
            SET batch_id = ?, pages = ?, segments = ?, stage = 'processing', submitted_at = ?
          WHERE instance_id = ?`,
        [batchId, pages, segments, submittedAt, instanceId],
      ),
    );
  });
}

// ---- poll ------------------------------------------------------------------------

export interface BatchCheck {
  ended: boolean;
  // When the check ran (its own clock): the poll loop times the next wait
  // from step results, so a replay times it the same way.
  checkedAt: number;
  counts: BatchCounts;
}

const sameCounts = (a: BatchCounts, b: BatchCounts) =>
  a.processing === b.processing &&
  a.succeeded === b.succeeded &&
  a.errored === b.errored &&
  a.expired === b.expired &&
  a.canceled === b.canceled;

// Read the batch status and keep it on the instance's row (GET /api/jobs
// shows it without calling Anthropic). The row is written only when the
// counts moved since `previous` (the last check's) or the batch ended, which
// also stamps ended_at: polling is dense, and most checks change nothing.
export function checkBatch({
  instanceId,
  batchId,
  previous,
}: {
  instanceId: string;
  batchId: string;
  previous: BatchCounts | null;
}): Effect.Effect<
  BatchCheck,
  StorageError | TransportError,
  AnthropicBatches | Database | WallClock
> {
  return Effect.gen(function* () {
    const batches = yield* AnthropicBatches;
    const db = yield* Database;
    const clock = yield* WallClock;
    const status = yield* batches.retrieve(batchId);
    const ended = status.processingStatus === "ended";
    const checkedAt = clock.now();
    const { counts } = status;
    if (ended || !previous || !sameCounts(previous, counts)) {
      yield* db.run(
        statement(
          `UPDATE review_batches
              SET stage = ?, processing_status = ?, ended_at = ?, anthropic_ended_at = ?,
                  processing = ?, succeeded = ?, errored = ?, expired = ?, canceled = ?
            WHERE instance_id = ?`,
          [
            ended ? "ingesting" : "processing",
            status.processingStatus,
            ended ? checkedAt : null,
            ended ? status.endedAt : null,
            counts.processing,
            counts.succeeded,
            counts.errored,
            counts.expired,
            counts.canceled,
            instanceId,
          ],
        ),
      );
    }
    return { ended, checkedAt, counts };
  });
}

// ---- ingest ----------------------------------------------------------------------

function readManifest({
  instanceId,
  parts,
}: {
  instanceId: string;
  parts: number;
}): Effect.Effect<ManifestEntry[], StorageError, Bucket> {
  return Effect.gen(function* () {
    const bucket = yield* Bucket;
    const keys = reviewKeys(instanceId);
    const entries: ManifestEntry[] = [];
    for (let index = 0; index < parts; index++) {
      const manifest = yield* bucket.getText(keys.manifest(index));
      if (manifest) entries.push(...(JSON.parse(manifest) as ManifestEntry[]));
    }
    return entries;
  });
}

function countLines(bytes: Uint8Array): number {
  let lines = 0;
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline === -1 ? bytes.length : newline;
    if (end > start) lines += 1;
    start = end + 1;
  }
  return lines;
}

// Whether the results are this instance's requests: no line carries a
// custom_id this instance didn't send, and every page it sent has a line,
// except as many as there are lines too garbled to read a custom_id from
// (those pages fail on their own, see review/apply.ts). False means the batch
// isn't ours (a retried submit adopted a stranger's).
export function resultsAreOwn({
  instanceId,
  bytes,
  manifest,
}: {
  instanceId: string;
  bytes: Uint8Array;
  manifest: readonly ManifestEntry[];
}): boolean {
  const expected = new Set(
    manifest.map((entry) =>
      reviewCustomId({ instanceId, fileId: entry.fileId }),
    ),
  );
  const lines = indexResultLines(bytes);
  const seen = new Set<string>();
  for (const line of lines) {
    if (!expected.has(line.customId)) return false;
    seen.add(line.customId);
  }
  const unreadable = countLines(bytes) - lines.length;
  return seen.size > 0 && expected.size - seen.size <= unreadable;
}

export const FOREIGN_BATCH = "adopted_foreign_batch";

// For a batch that turned out not to be ours: apply nothing, give the pages
// back to the queue untouched (no try counted), and fail the batch.
export function abandonForeignBatch(
  instanceId: string,
): Effect.Effect<void, StorageError, Database | WallClock> {
  return releaseClaims({ instanceId, retry: true }).pipe(
    Effect.andThen(
      endBatch({ instanceId, stage: "failed", error: FOREIGN_BATCH }),
    ),
  );
}

// Copy the results JSONL into R2 as it came (never parsed whole), and check
// it belongs to this instance before anything is applied.
export function storeResults({
  instanceId,
  batchId,
  parts,
}: {
  instanceId: string;
  batchId: string;
  parts: number;
}): Effect.Effect<
  { key: string; bytes: number; own: boolean },
  StorageError | TransportError,
  Bucket | AnthropicBatches
> {
  return Effect.gen(function* () {
    const bucket = yield* Bucket;
    const batches = yield* AnthropicBatches;
    const key = reviewKeys(instanceId).results;
    const bytes = yield* batches.results(batchId);
    yield* bucket.putBytes({
      key,
      bytes,
      contentType: "application/x-ndjson",
    });
    const manifest = yield* readManifest({ instanceId, parts });
    return {
      key,
      bytes: bytes.byteLength,
      own: resultsAreOwn({ instanceId, bytes, manifest }),
    };
  });
}

// Pages leave the queue once their batch has ended; the consumer re-adds any
// that need another try (expired, or changed while in review). When the
// Workflow gives up on a batch, `retry` returns them to the queue unclaimed.
export function releaseClaims({
  instanceId,
  retry,
}: {
  instanceId: string;
  retry: boolean;
}): Effect.Effect<void, StorageError, Database> {
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.batch(
      retry
        ? [
            statement(
              "UPDATE review_queue SET instance_id = NULL WHERE instance_id = ?",
              [instanceId],
            ),
            statement(
              "UPDATE segment_review_queue SET instance_id = NULL WHERE instance_id = ?",
              [instanceId],
            ),
          ]
        : [
            statement("DELETE FROM review_queue WHERE instance_id = ?", [
              instanceId,
            ]),
            statement(
              "DELETE FROM segment_review_queue WHERE instance_id = ?",
              [instanceId],
            ),
          ],
    );
  });
}

export interface ResultLine {
  customId: string;
  offset: number;
  length: number;
}

const NEWLINE = 0x0a;
// custom_id is the first key of a results line; a longer prefix is decoded
// only if it isn't.
const PREFIX_BYTES = 200;
const CUSTOM_ID_FIELD = /"custom_id"\s*:\s*"([A-Za-z0-9_-]{1,64})"/;

// Byte range and custom_id of every line of a results JSONL, found by
// scanning for newlines (native) and decoding only each line's start, so the
// cost doesn't grow with how much Opus wrote.
export function indexResultLines(bytes: Uint8Array): ResultLine[] {
  const decoder = new TextDecoder();
  const lines: ResultLine[] = [];
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline === -1 ? bytes.length : newline;
    if (end > start) {
      const line = bytes.subarray(start, end);
      const match =
        CUSTOM_ID_FIELD.exec(decoder.decode(line.subarray(0, PREFIX_BYTES))) ??
        CUSTOM_ID_FIELD.exec(decoder.decode(line));
      if (match?.[1]) {
        lines.push({ customId: match[1], offset: start, length: end - start });
      }
    }
    start = end + 1;
  }
  return lines;
}

// What to apply for each page and segment in the batch: its line in the
// stored results and what it was sent with. The Workflow applies them in
// steps (applyChunk) instead of a queue message each: on the Free plan a
// message costs 3 of the day's 10,000 queue operations, and a 400-item batch
// sent one per item used 1,200 of them.
export function planApplies({
  instanceId,
  batchId,
  parts,
}: {
  instanceId: string;
  batchId: string;
  parts: number;
}): Effect.Effect<ReviewApplyMessage[], StorageError, Bucket> {
  return Effect.gen(function* () {
    const bucket = yield* Bucket;
    const keys = reviewKeys(instanceId);

    const results = yield* bucket.getBytes(keys.results);
    const lineOf = new Map(
      indexResultLines(results?.bytes ?? new Uint8Array()).map((line) => [
        line.customId,
        { offset: line.offset, length: line.length },
      ]),
    );
    return (yield* readManifest({ instanceId, parts })).map(
      (entry): ReviewApplyMessage => {
        const customId = reviewCustomId({ instanceId, fileId: entry.fileId });
        return {
          kind: "review_apply",
          ...(entry.target ? { target: entry.target } : {}),
          batchId,
          fileId: entry.fileId,
          customId,
          bookId: entry.bookId,
          effort: entry.effort,
          textSha: entry.textSha,
          attempt: entry.attempt,
          requested: entry.requested,
          resultsKey: keys.results,
          line: lineOf.get(customId) ?? null,
        };
      },
    );
  });
}

// Items applied per Workflow step, sized so a step stays well inside the
// Free plan's 10 ms of CPU and 50 D1 queries (a D1 batch counts once). On
// real D1 (test/contract/review-apply.test.ts) a full page takes 4 queries,
// 8 rows read and 9 written; a segment 5 queries, 14 read and 9 written. On
// fakes in Node (review.test.ts, videos-flow.test.ts) a page takes about
// 0.8 ms of CPU and a segment 1.5 ms; each also makes one search-index call.
// A 100-page, 300-segment batch takes 25 + 75 apply steps of the Workflow's
// 1,024 (test/review-cpu.test.ts times every step of one).
export const APPLY_CHUNK = { page: 4, segment: 4 } as const;

// The plan in step-sized chunks of one kind each, pages first.
export function applyChunks(
  messages: readonly ReviewApplyMessage[],
): ReviewApplyMessage[][] {
  const chunks: ReviewApplyMessage[][] = [];
  for (const target of ["page", "segment"] as const) {
    const items = messages.filter(
      (m) => (m.target === "segment" ? "segment" : "page") === target,
    );
    for (let i = 0; i < items.length; i += APPLY_CHUNK[target]) {
      chunks.push(items.slice(i, i + APPLY_CHUNK[target]));
    }
  }
  return chunks;
}

// Apply one chunk, in order. A failure fails the step; its retry skips the
// items already recorded (one read each) and carries on from there.
export function applyChunk(
  messages: readonly ReviewApplyMessage[],
): Effect.Effect<
  number,
  StorageError,
  Database | Bucket | PageIndexer | SegmentSearch | WallClock
> {
  return Effect.gen(function* () {
    let applied = 0;
    for (const message of messages) {
      const status =
        message.target === "segment"
          ? yield* applySegmentReview(message)
          : yield* applyReview(message);
      if (status !== "duplicate") applied += 1;
    }
    return applied;
  });
}

// A chunk whose step ran out of retries: record each item it didn't apply
// under Activity's "Gave up". The items are not queued for review again; the
// batch's results stay in R2, already paid for.
export function recordUnapplied({
  messages,
  error,
}: {
  messages: readonly ReviewApplyMessage[];
  error: string;
}): Effect.Effect<void, StorageError, Database | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const clock = yield* WallClock;
    const at = clock.now();
    yield* db.batch(
      messages.map((body) => failedReviewApply({ body, error, at })),
    );
  });
}

// The batch's last stage: 'applying' once every page has been handed to the
// queue (GET /api/jobs shows it done when every page has a review row), or
// 'timed_out' when the Workflow gave up waiting. Also records how many status
// checks and Workflow steps the batch took, for tuning the poll schedule.
export function finalizeBatch({
  instanceId,
  ended,
  resultsKey,
  checks,
  steps,
}: {
  instanceId: string;
  ended: boolean;
  resultsKey: string | null;
  checks: number;
  steps: number;
}): Effect.Effect<void, StorageError, Database | WallClock> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const clock = yield* WallClock;
    yield* db.run(
      statement(
        `UPDATE review_batches
            SET stage = ?, ended_at = COALESCE(ended_at, ?), results_key = ?,
                checks = ?, steps = ?
          WHERE instance_id = ?`,
        [
          ended ? "applying" : "timed_out",
          clock.now(),
          resultsKey,
          checks,
          steps,
          instanceId,
        ],
      ),
    );
  });
}

// ---- cron ------------------------------------------------------------------------

// Waiting pages and segments no instance has claimed yet.
export function countPending(): Effect.Effect<number, StorageError, Database> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const row = yield* db.first<{ n: number }>(
      statement(
        `SELECT (SELECT COUNT(*) FROM review_queue WHERE instance_id IS NULL)
              + (SELECT COUNT(*) FROM segment_review_queue WHERE instance_id IS NULL) AS n`,
      ),
    );
    return row?.n ?? 0;
  });
}
