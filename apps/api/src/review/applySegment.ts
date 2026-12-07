// Applies one lecture video segment's Opus review: apply.ts for segments. The
// answer is the corrected segment text; it replaces the segment's text only
// if the segment wasn't hand-edited and still has the text that was sent,
// and only if it looks like a correction (no harakat added, about the same
// number of words). The word timings are carried over to the new text by a
// word diff (videos/align.ts), and the old text is kept as a revision.
//
// Everything is in D1 (a segment is a few KB), so the change, its revision
// and its review record land in one transaction. A hand edit that lands
// between the read and that transaction wins: the update is conditional on
// the text that was read, and the review is then recorded as a conflict.

import { Effect } from "effect";
import { resolveFailure } from "../dlq";
import type { StorageError } from "../effect/errors";
import {
  Bucket,
  Database,
  isRecord,
  readAnthropicMessage,
  SegmentSearch,
  type Statement,
  statement,
  WallClock,
} from "../effect/services";
import { REVIEW_MODEL, type ReviewUsage, reviewCostUsd } from "../lib/cost";
import { sha256Hex } from "../lib/ocrRuns";
import { addSpend, spendDay } from "../lib/spend";
import { splitWords } from "../videos/align";
import { segmentDocs } from "../videos/search";
import { countHarakat, nextSegmentText } from "../videos/segmentText";
import {
  correctedText,
  NO_USAGE,
  PERMANENT_ERROR_TYPES,
  type ReviewStatus,
  readBatchResult,
  readUsage,
} from "./apply";
import { diffPageWords, type PageDiffStats } from "./correction";
import { REVIEW_MAX_ATTEMPTS, type ReviewApplyMessage } from "./message";
import { SEGMENT_REVIEW_MAX_TOKENS } from "./segmentPrompt";

export type SegmentInvalidReason =
  | "max_tokens"
  | "empty_text"
  | "harakat_added"
  | "word_count_changed";

// A correction may change a few words' count (a misheard word that was two),
// not rewrite the passage.
export const MAX_WORD_COUNT_CHANGE = 3;
export const MAX_WORD_COUNT_CHANGE_SHARE = 0.05;

const TRANSCRIPT_TAGS = /^\s*<transcript>\s*|\s*<\/transcript>\s*$/g;

interface SegmentRecord {
  status: ReviewStatus;
  errorType?: string | null;
  error?: string | null;
  stats?: PageDiffStats | null;
  wordsTotal?: number;
  usage?: ReviewUsage;
}

interface SegmentRow {
  text: string;
  word_times: string;
  uncertain: string | null;
  text_edited_at: number | null;
}

// Why a corrected segment must not replace the original, or null.
export function rejectSegmentCorrection({
  original,
  corrected,
}: {
  original: string;
  corrected: string;
}): { reason: SegmentInvalidReason; detail: string } | null {
  if (corrected.trim() === "") {
    return { reason: "empty_text", detail: "the answer was empty" };
  }
  const addedHarakat = countHarakat(corrected) - countHarakat(original);
  if (addedHarakat > 0) {
    return {
      reason: "harakat_added",
      detail: `the answer added ${addedHarakat} harakat`,
    };
  }
  const before = splitWords(original).length;
  const after = splitWords(corrected).length;
  const allowed = Math.max(
    MAX_WORD_COUNT_CHANGE,
    Math.floor(before * MAX_WORD_COUNT_CHANGE_SHARE),
  );
  if (Math.abs(after - before) > allowed) {
    return {
      reason: "word_count_changed",
      detail: `${before} words became ${after}`,
    };
  }
  return null;
}

export function applySegmentReview(
  msg: ReviewApplyMessage,
): Effect.Effect<
  ReviewStatus | "duplicate",
  StorageError,
  Database | Bucket | SegmentSearch | WallClock
> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const bucket = yield* Bucket;
    const clock = yield* WallClock;
    const segmentId = msg.fileId;
    const videoId = msg.bookId;
    const key = [segmentId, msg.batchId];

    const seen = yield* db.first<{ status: string }>(
      statement(
        "SELECT status FROM segment_reviews WHERE segment_id = ? AND batch_id = ?",
        key,
      ),
    );
    if (seen) return "duplicate" as const;

    const notRecorded = {
      sql: "NOT EXISTS (SELECT 1 FROM segment_reviews WHERE segment_id = ? AND batch_id = ?)",
      params: key,
    };

    const spend = ({
      usage,
      reviewed,
      at,
    }: {
      usage: ReviewUsage;
      reviewed: boolean;
      at: number;
    }): Statement[] =>
      usage.inputTokens > 0 || usage.outputTokens > 0
        ? [
            addSpend({
              row: {
                day: spendDay(at),
                bookId: videoId,
                kind: "review",
                model: REVIEW_MODEL,
                costUsd: reviewCostUsd(usage),
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheCreationInputTokens: usage.cacheCreationInputTokens,
                cacheReadInputTokens: usage.cacheReadInputTokens,
                calls: 1,
                pages: reviewed ? 1 : 0,
              },
              onlyIf: notRecorded,
            }),
            // The video's running total, which the list and detail show.
            statement(
              `UPDATE videos SET review_cost_usd = COALESCE(review_cost_usd, 0) + ?
                WHERE id = ? AND ${notRecorded.sql}`,
              [reviewCostUsd(usage), videoId, ...notRecorded.params],
            ),
          ]
        : [];

    // The segment's review fields. `status` is SQL so the applied path can
    // decide between applied and conflict from what the update did.
    const reviewFields = ({
      statusSql,
      statusParams,
      record,
      at,
    }: {
      statusSql: string;
      statusParams: string[];
      record: SegmentRecord;
      at: number;
    }): Statement => {
      const usage = record.usage ?? NO_USAGE;
      const billed = usage.inputTokens > 0 || usage.outputTokens > 0;
      const stats = record.stats ?? { wordsAdded: 0, wordsRemoved: 0 };
      // The SET expressions see the row as it was, so "reviewed" is decided
      // from the new status expression, not the review_status column.
      const reviewedSql = `(${statusSql}) IN ('applied', 'no_changes')`;
      return statement(
        `UPDATE video_segments
            SET review_cost_usd = CASE WHEN ? THEN COALESCE(review_cost_usd, 0) + ? ELSE review_cost_usd END,
                review_status = ${statusSql},
                reviewed_at = CASE WHEN ${reviewedSql} THEN ? ELSE reviewed_at END,
                review_words_added = CASE WHEN ${reviewedSql} THEN ? ELSE review_words_added END,
                review_words_removed = CASE WHEN ${reviewedSql} THEN ? ELSE review_words_removed END,
                updated_at = ?
          WHERE id = ? AND ${notRecorded.sql}`,
        [
          billed ? 1 : 0,
          reviewCostUsd(usage),
          ...statusParams,
          ...statusParams,
          at,
          ...statusParams,
          stats.wordsAdded,
          ...statusParams,
          stats.wordsRemoved,
          at,
          segmentId,
          ...notRecorded.params,
        ],
      );
    };

    const insertReview = ({
      statusSql,
      statusParams,
      revisionSql,
      revisionParams = [],
      record,
      at,
    }: {
      statusSql: string;
      statusParams: string[];
      revisionSql: string;
      revisionParams?: string[];
      record: SegmentRecord;
      at: number;
    }): Statement => {
      const usage = record.usage ?? NO_USAGE;
      const stats = record.stats ?? { wordsAdded: 0, wordsRemoved: 0 };
      return statement(
        `INSERT OR IGNORE INTO segment_reviews (
           segment_id, batch_id, video_id, created_at, model, effort, attempt, status,
           error_type, error, words_added, words_removed, words_total,
           input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
           output_tokens, cost_usd, revision_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ${statusSql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${revisionSql})`,
        [
          segmentId,
          msg.batchId,
          videoId,
          at,
          REVIEW_MODEL,
          msg.effort,
          msg.attempt,
          ...statusParams,
          record.errorType ?? null,
          record.error?.slice(0, 500) ?? null,
          stats.wordsAdded,
          stats.wordsRemoved,
          record.wordsTotal ?? 0,
          usage.inputTokens,
          usage.cacheCreationInputTokens,
          usage.cacheReadInputTokens,
          usage.outputTokens,
          reviewCostUsd(usage),
          ...revisionParams,
        ],
      );
    };

    const reviewed = (status: ReviewStatus) =>
      status === "applied" || status === "no_changes";

    const finish = (record: SegmentRecord, extra: Statement[] = []) => {
      const at = clock.now();
      return db
        .batch([
          ...spend({
            usage: record.usage ?? NO_USAGE,
            reviewed: reviewed(record.status),
            at,
          }),
          reviewFields({
            statusSql: "?",
            statusParams: [record.status],
            record,
            at,
          }),
          ...extra,
          insertReview({
            statusSql: "?",
            statusParams: [record.status],
            revisionSql: "NULL",
            record,
            at,
          }),
          ...(reviewed(record.status)
            ? [resolveFailure({ kind: "review_apply", fileId: segmentId, at })]
            : []),
        ])
        .pipe(Effect.as(record.status));
    };

    const requeue = (attempts = 0) =>
      statement(
        `INSERT OR IGNORE INTO segment_review_queue (segment_id, video_id, queued_at, attempts, requested)
         SELECT ?, id, ?, ?, ? FROM videos WHERE id = ? AND (review_enabled = 1 OR ? = 1)`,
        [
          segmentId,
          clock.now(),
          attempts,
          msg.requested ? 1 : 0,
          videoId,
          msg.requested ? 1 : 0,
        ],
      );
    const retryLater = ({
      status,
      errorType,
      error,
    }: {
      status: "errored" | "expired" | "canceled";
      errorType: string;
      error: string | null;
    }) => {
      const attempts = msg.attempt + 1;
      return attempts >= REVIEW_MAX_ATTEMPTS
        ? finish({ status: "failed", errorType, error })
        : finish({ status, errorType, error }, [requeue(attempts)]);
    };

    const bytes = msg.line
      ? yield* bucket.getRange({ key: msg.resultsKey, ...msg.line })
      : null;
    if (!bytes) {
      return yield* retryLater({
        status: "errored",
        errorType: "missing_result",
        error: "the batch results have no line for this segment",
      });
    }
    const result = readBatchResult({
      line: new TextDecoder().decode(bytes),
      customId: msg.customId,
    });
    if (result.type === "expired" || result.type === "canceled") {
      return yield* retryLater({
        status: result.type,
        errorType: result.type,
        error: null,
      });
    }
    if (result.type === "errored") {
      if (PERMANENT_ERROR_TYPES.has(result.errorType)) {
        return yield* finish({
          status: "failed",
          errorType: result.errorType,
          error: result.error,
        });
      }
      return yield* retryLater({ status: "errored", ...result });
    }

    const usage = readUsage(result.message);
    const stopReason = isRecord(result.message)
      ? result.message.stop_reason
      : undefined;
    if (stopReason === "refusal") {
      return yield* finish({ status: "refused", usage });
    }
    if (stopReason === "max_tokens") {
      return yield* finish({
        status: "invalid_output",
        errorType: "max_tokens",
        error: `the answer was cut off at max_tokens (${SEGMENT_REVIEW_MAX_TOKENS})`,
        usage,
      });
    }

    const segment = yield* db.first<SegmentRow>(
      statement(
        "SELECT text, word_times, uncertain, text_edited_at FROM video_segments WHERE id = ?",
        [segmentId],
      ),
    );
    if (!segment) return yield* finish({ status: "page_gone", usage });
    if (segment.text_edited_at !== null) {
      return yield* finish({ status: "skipped_hand_edited", usage });
    }
    const original = segment.text;
    if ((yield* Effect.promise(() => sha256Hex(original))) !== msg.textSha) {
      return yield* finish({ status: "stale", usage }, [requeue()]);
    }

    const answer = readAnthropicMessage(result.message).text;
    const corrected = splitWords(
      correctedText({ answer, original }).replace(TRANSCRIPT_TAGS, ""),
    ).join(" ");
    const wordsTotal = splitWords(original).length;
    if (corrected === original) {
      return yield* finish({ status: "no_changes", usage, wordsTotal });
    }
    const stats = diffPageWords({ before: original, after: corrected });
    const rejection = rejectSegmentCorrection({ original, corrected });
    if (rejection) {
      return yield* finish({
        status: "invalid_output",
        errorType: rejection.reason,
        error: rejection.detail,
        usage,
        stats,
        wordsTotal,
      });
    }

    const next = nextSegmentText({ current: segment, text: corrected });
    const at = clock.now();
    const record: SegmentRecord = {
      status: "applied",
      usage,
      stats,
      wordsTotal,
    };
    const stillOriginal =
      "EXISTS (SELECT 1 FROM video_segments WHERE id = ? AND text = ? AND text_edited_at IS NULL)";
    const nowCorrected =
      "EXISTS (SELECT 1 FROM video_segments WHERE id = ? AND text = ?)";
    const appliedSql = `CASE WHEN ${nowCorrected} THEN 'applied' ELSE 'conflict' END`;
    yield* db.batch([
      ...spend({ usage, reviewed: true, at }),
      // The revision first (only if the text is still the original), so its
      // id is last_insert_rowid() for the review row; nothing in between
      // inserts into a rowid table.
      statement(
        `INSERT INTO segment_revisions
           (segment_id, video_id, change, model, note, prev_text, prev_times, prev_uncertain, created_at)
         SELECT ?, ?, 'review', ?, ?, ?, ?, ?, ?
          WHERE ${notRecorded.sql} AND ${stillOriginal}`,
        [
          segmentId,
          videoId,
          REVIEW_MODEL,
          `Opus review (${msg.batchId}): ${stats.wordsAdded} words added, ${stats.wordsRemoved} removed`,
          original,
          segment.word_times,
          segment.uncertain,
          at,
          ...notRecorded.params,
          segmentId,
          original,
        ],
      ),
      statement(
        `UPDATE video_segments SET text = ?, word_times = ?, uncertain = ?, updated_at = ?
          WHERE id = ? AND text = ? AND text_edited_at IS NULL AND ${notRecorded.sql}`,
        [
          next.text,
          next.wordTimes,
          next.uncertain,
          at,
          segmentId,
          original,
          ...notRecorded.params,
        ],
      ),
      reviewFields({
        statusSql: `CASE WHEN text = ? THEN 'applied' ELSE 'conflict' END`,
        statusParams: [next.text],
        record,
        at,
      }),
      insertReview({
        statusSql: appliedSql,
        statusParams: [segmentId, next.text],
        revisionSql: `CASE WHEN ${nowCorrected} THEN last_insert_rowid() END`,
        revisionParams: [segmentId, next.text],
        record,
        at,
      }),
    ]);
    const outcome = yield* db.first<{ status: ReviewStatus }>(
      statement(
        "SELECT status FROM segment_reviews WHERE segment_id = ? AND batch_id = ?",
        key,
      ),
    );
    if (outcome?.status === "applied") {
      const search = yield* SegmentSearch;
      yield* segmentDocs({ segmentIds: [segmentId] }).pipe(
        Effect.flatMap((docs) => search.upsert(docs)),
        Effect.catch((cause) =>
          Effect.logWarning("segment search update failed").pipe(
            Effect.annotateLogs({ index_error: String(cause) }),
          ),
        ),
      );
    }
    return outcome?.status ?? "applied";
  });
}
