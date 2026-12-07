/**
 * Shared API contract types for the Qira'a digitization API.
 *
 * The Cloudflare Worker (apps/api) owns the canonical Zod schemas in
 * apps/api/src/types.ts. These hand-written types mirror the public request
 * and response shapes so clients (apps/mobile) get typed access with zero
 * runtime dependencies. Keep them in sync with the Zod schemas when the
 * contract changes.
 */

/** States a page fragment moves through, server-side. */
export type FileState =
  | "captured"
  | "queued"
  | "processing"
  | "rate_limited"
  | "done"
  | "needs_review"
  | "approved"
  | "failed";

/** Content types the upload endpoint accepts for a page fragment: raster images only (no PDF). */
export const UPLOAD_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

/** OCR provider a book runs first; the other is the fallback on a transient failure. */
export type OcrEngine = "inkling" | "claude";

/** A book: one copy/scan of a work. Copies of one work share a work_id. */
export interface Book {
  id: string;
  title: string;
  created_at: number;
  /** The work this copy belongs to; null/undefined = ungrouped/standalone. */
  work_id?: string | null;
  ocr_instructions?: string | null;
  /** OCR provider that runs first; null/undefined = default (inkling). */
  ocr_engine?: OcrEngine | null;
  /** OCR paused for this book: its pages wait in 'queued' until resumed. */
  paused?: boolean;
  /** Opus review on: pages are proofread against the scan after OCR (costs money). */
  review_enabled?: boolean;
  /** Opus effort for reviews; null/undefined = default (low). */
  review_effort?: ReviewEffort | null;
}

/** Opus review effort level. */
export type ReviewEffort = "low" | "medium" | "high";

/**
 * What one page's Opus review costs, for an estimate before any review has
 * run (batch prices, low effort; a trial measured $0.02-0.06 a page). Once
 * reviews exist, GET /api/reviews/summary's cost_per_page_usd is better.
 */
export const DEFAULT_REVIEW_COST_PER_PAGE_USD = 0.03;

/** POST /api/books/:bookId/review */
export interface QueueReviewResponse {
  success: true;
  /** Pages newly added to the review queue. */
  queued: number;
  /** Done pages left out because a person edited them. */
  skipped_hand_edited?: number;
  /** Pages already waiting or in a running batch. */
  already_queued?: number;
}

/** POST /api/books/:bookId/files/:fileId/review (202) */
export interface QueuePageReviewResponse {
  success: true;
  /** The page was newly added to the review queue. */
  queued: boolean;
  /** The page was already waiting or in a running batch. */
  already_queued: boolean;
  /**
   * A review run was started for it (or one started this minute already
   * exists). False: a run is going, and the page waits for the next one.
   */
  run_started: boolean;
  /** The run's Workflow instance id when run_started, else null. */
  instance_id: string | null;
}

/**
 * Why a page can't be sent for review, or null if it can. Mirrors the API's
 * 409s for POST .../files/:fileId/review.
 */
export const pageReviewBlockedReason = (
  file: Pick<FileStatus, "state" | "preview" | "text_edited_at">,
): string | null => {
  if (file.state !== "done") return "Not transcribed yet";
  if (file.preview?.trim() === "") return "Blank page, nothing to review";
  if (file.text_edited_at !== null)
    return "Hand-edited pages can't be reviewed";
  return null;
};

/** The short notice shown after a page was sent for review. */
export const pageReviewNotice = (res: QueuePageReviewResponse): string =>
  res.run_started
    ? "Queued; review started"
    : "Queued; starts with the next run";

/** Outcome of one page's review try (page_reviews.status). */
export type PageReviewStatus =
  | "applied"
  | "no_changes"
  | "skipped_hand_edited"
  | "stale"
  | "conflict"
  | "page_gone"
  | "invalid_output"
  | "refused"
  /** errored, expired, canceled: queued again for another try. */
  | "errored"
  | "expired"
  | "canceled"
  /** Not retried: an invalid request, or the third try in a row without a review. */
  | "failed";

/**
 * Why an invalid_output review wasn't applied (page_reviews.error_type). The
 * last three are guards on the corrected page; the page keeps its text.
 */
export const INVALID_OUTPUT_REASONS: Record<string, string> = {
  max_tokens: "Answer cut off",
  legacy_output: "Old answer format, queued again",
  empty_text: "Rejected: empty page",
  text_loss: "Rejected: text missing",
  footnotes_lost: "Rejected: footnotes missing",
};

/**
 * full_page: Opus returned the corrected page and the server diffed it
 * (words_added/removed). edits: an older review made of find-and-replace
 * edits (edits, edits_*). null: no answer was compared with the page.
 */
export type ReviewFormat = "full_page" | "edits" | null;

/** An edit of an older find-and-replace review. */
export interface ReviewedEdit {
  find: string;
  replace: string;
  category: string;
  /** False when `find` didn't match exactly once (failed to apply). */
  applied: boolean;
}

export interface PageReview {
  batch_id: string;
  created_at: number;
  model: string;
  effort: string;
  /** Earlier tries of this page that ended without a review. */
  attempt: number;
  status: PageReviewStatus;
  error_type: string | null;
  error: string | null;
  format: ReviewFormat;
  /** Word diff of the correction (full_page only). */
  words_added: number | null;
  words_removed: number | null;
  /** Older find-and-replace reviews only; 0 for full_page. */
  edits_proposed: number;
  edits_applied: number;
  edits_failed: number;
  /** Older find-and-replace reviews only; empty for full_page. */
  edits: ReviewedEdit[];
  chars_changed: number;
  chars_total: number;
  cost_usd: number;
  /** The "review" history entry; GET .../text?rev=<id> is the text before it. */
  revision_id: number | null;
}

/** GET /api/books/:bookId/files/:fileId/reviews (newest first). */
export interface PageReviewsResponse {
  success: true;
  file_id: string;
  reviews: PageReview[];
}

/** One row of GET /api/reviews: a page review, without an older review's edits. */
export interface RecentPageReview {
  file_id: string;
  batch_id: string;
  book_id: string;
  book_title: string | null;
  /** Null if the page is unnumbered or was deleted since. */
  page_number: number | null;
  created_at: number;
  model: string;
  effort: string;
  status: PageReviewStatus;
  error_type: string | null;
  format: ReviewFormat;
  /** See PageReview. */
  words_added: number | null;
  words_removed: number | null;
  edits_proposed: number;
  edits_applied: number;
  edits_failed: number;
  chars_changed: number;
  cost_usd: number;
  /** The "review" history entry; GET .../text?rev=<id> is the text before it. */
  revision_id: number | null;
}

/** GET /api/reviews (newest first). */
export interface RecentReviewsResponse {
  success: true;
  since: number;
  book_id: string | null;
  reviews: RecentPageReview[];
}

/** GET /api/reviews/summary */
export interface ReviewSummaryResponse {
  success: true;
  since: number;
  book_id: string | null;
  pages_reviewed: number;
  pages_changed: number;
  pages_not_reviewed: number;
  pages_skipped: number;
  by_status: Partial<Record<PageReviewStatus, number>>;
  /** Words the applied corrections added and removed (older reviews count 0). */
  words: { added: number; removed: number };
  /** Characters changed by applied reviews / characters of the reviewed pages. */
  text_changed_share: number | null;
  cost_usd: number;
  cost_per_page_usd: number | null;
  hand_edited_after_review: number;
  /** Review batches started in the window (all books), for tuning polling. */
  batches: {
    count: number;
    pages_avg: number | null;
    /** Submission to Anthropic's ended_at, ms (nearest-rank percentiles). */
    duration_ms: { p50: number | null; p90: number | null; max: number | null };
    /** Anthropic's ended_at to the check that saw it, ms. */
    polling_lag_ms: { p50: number | null; max: number | null };
    checks: { avg: number | null; max: number | null };
    steps: { avg: number | null; max: number | null };
  };
}

export type ReviewBatchStage =
  | "preparing"
  | "submitting"
  | "processing"
  | "ingesting"
  | "applying"
  | "done"
  | "empty"
  | "timed_out"
  | "failed";

export interface ReviewBatchJob {
  instance_id: string;
  batch_id: string | null;
  stage: ReviewBatchStage;
  /** The Workflow instance's coarse status, for in-flight batches only. */
  instance_status: string | null;
  pages: number;
  /** Pages whose review has been recorded. */
  reviewed: number;
  /** Lecture video segments in the batch, and those recorded (0 before videos). */
  segments?: number;
  segments_reviewed?: number;
  created_at: number;
  submitted_at: number | null;
  /** When a status check first saw the batch ended. */
  ended_at: number | null;
  /** When Anthropic finished it; ended_at minus this is the polling lag. */
  anthropic_ended_at: number | null;
  /** Status checks run; set when the batch is finalized. */
  checks: number | null;
  /** Workflow steps used, sleeps included; set when the batch is finalized. */
  steps: number | null;
  /** Anthropic's counts as of the last check that saw them change. */
  request_counts: {
    processing: number;
    succeeded: number;
    errored: number;
    expired: number;
    canceled: number;
  };
  /** Pages whose review changed the text. */
  changed: number;
  /** Words the applied corrections added and removed (older reviews count 0). */
  words_added: number;
  words_removed: number;
  /** Pages that ended without a review (failed or retried). */
  errors: number;
  cost_usd: number;
  error: string | null;
}

export interface OcrBookJob {
  book_id: string;
  title: string;
  paused: boolean;
  queued: number;
  processing: number;
  rate_limited: number;
  failed: number;
  /** Null for paused books. */
  oldest_queued_at: number | null;
  done_last_hour: number;
  /** Counts over the recent window (JobsResponse.ocr.recent_since). */
  recent_runs: number;
  fell_back: number;
  retried: number;
}

export interface OcrProblemPage {
  file_id: string;
  book_id: string;
  created_at: number;
  status: string;
  final_model: string | null;
  fell_back: boolean;
  fallback_reason: string | null;
  delivery_attempt: number;
  error_type: string | null;
}

/** A queue message that ran out of retries, not yet resolved by a later success. */
export interface FailedMessage {
  /** "<kind>:<file_id>". */
  id: string;
  kind: "ocr" | "review_apply" | "reindex";
  /** Empty for reindex. */
  file_id: string;
  book_id: string | null;
  book_title: string | null;
  /** The page's printed number, if known. */
  page_number: number | null;
  /** The review batch id (review_apply) or the book id (reindex). */
  ref: string | null;
  /** The last error seen; null if it wasn't kept. */
  error: string | null;
  attempts: number;
  first_failed_at: number;
  last_failed_at: number;
}

/** GET /api/jobs: running work. Refresh on demand; don't poll. */
export interface JobsResponse {
  success: true;
  now: number;
  ocr: {
    books: OcrBookJob[];
    recent_since: number;
    problem_pages: OcrProblemPage[];
  };
  failed: {
    /** Unresolved failed messages. */
    count: number;
    /** The 10 newest, by first_failed_at. */
    recent: FailedMessage[];
  };
  review: {
    in_flight: ReviewBatchJob[];
    waiting: {
      book_id: string;
      title: string;
      pages: number;
      retrying: number;
    }[];
    /** Videos with segments waiting for the next batch. */
    waiting_videos?: {
      video_id: string;
      title: string;
      segments: number;
      retrying: number;
    }[];
    /** The last 10 finished batches. */
    recent: ReviewBatchJob[];
    /**
     * More than 1,000 pages or segments wait: the waiting counts cover the
     * oldest 1,000 of each. Absent from older APIs.
     */
    waiting_capped?: boolean;
  };
}

/** A tag (subject/genre), shared across works. */
export interface Tag {
  id: string;
  name: string;
}

/** A work: the abstract book that copies (Book rows) belong to. */
export interface Work {
  id: string;
  name: string;
  author?: string | null;
  created_at: number;
  /** Tag names attached to this work. */
  tags: string[];
}

/** Work plus a count of its copies (the library group header). */
export interface WorkWithCounts extends Work {
  copies_total: number;
}

/** Billed spend of one kind (from the daily spend rollup). */
export interface SpendTotals {
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  /** Billed provider calls. */
  calls: number;
  /** Pages transcribed (OCR) or reviewed (review). */
  pages: number;
}

/** A book's usage. */
export interface Usage {
  /** Tokens and cost of the OCR of the pages' current text (older clients). */
  input_tokens: number;
  output_tokens: number;
  /** null if any contributing model has no known price. */
  cost_usd: number | null;
  /** Everything OCR billed, re-runs and failed-but-billed calls included. */
  ocr?: SpendTotals;
  /** Everything the Opus review billed. */
  review?: SpendTotals;
  total_cost_usd?: number;
}

export type SpendKind = "ocr" | "review" | "transcribe";

/** GET /api/spend */
export interface SpendResponse {
  success: true;
  /** First UTC day of the window ('YYYY-MM-DD'). */
  since_day: string;
  book_id: string | null;
  total_cost_usd: number;
  by_model: (SpendTotals & {
    kind: SpendKind;
    model: string;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  })[];
  /** Days with any spend, oldest first. */
  daily: {
    day: string;
    ocr_cost_usd: number;
    review_cost_usd: number;
    /** Lecture video transcription (ElevenLabs). */
    transcribe_cost_usd?: number;
  }[];
  /** The 5 costliest books per kind (empty when filtered to one book). */
  top_books: {
    kind: SpendKind;
    /** "video": book_id is a lecture video's id. */
    type?: "book" | "video";
    book_id: string;
    title: string | null;
    cost_usd: number;
    pages: number;
  }[];
}

/** Book plus a per-state file count (the dashboard/library summary). */
export interface BookWithStatus extends Book {
  files_total: number;
  /** File count keyed by state; only present states appear. */
  counts: Partial<Record<FileState, number>>;
  /** Aggregate usage across done pages. Present on book fetch; null if no
   *  page has usage data yet. Omitted by the list endpoint. */
  usage?: Usage | null;
}

/** A stored page fragment. Mirrors the `files` table. */
export interface FileRecord {
  file_id: string;
  book_id: string;
  r2_key: string;
  state: FileState;
  text_key: string | null;
  page_number: number | null;
  role: string | null;
  order_hint: number | null;
  created_at: number;
  updated_at: number;
}

/** Per-file status row (no heavy text) — the status endpoint payload. */
export interface FileStatus {
  file_id: string;
  page_number: number | null;
  state: FileState;
  role: string | null;
  order_hint: number | null;
  preview: string | null;
  error: string | null;
  updated_at: number;
  /** When the text was last edited by hand (epoch ms); null if never. */
  text_edited_at: number | null;
  /** OCR usage; null for pages done before tracking, or not yet done. */
  input_tokens: number | null;
  output_tokens: number | null;
  /** Derived (tokens x model price); null if the model has no known price. */
  cost_usd: number | null;
  /** Same as cost_usd: the OCR of the page's current text. */
  ocr_cost_usd?: number | null;
  /** What the page's Opus reviews cost; null if never reviewed. */
  review_cost_usd?: number | null;
  /** Outcome of the page's latest Opus review try; null if never tried. */
  review_status?: PageReviewStatus | null;
  /** When an Opus review last got through (applied or no changes); null if never. */
  reviewed_at?: number | null;
  /** Word diff of that review; null for older (find-and-replace) reviews. */
  review_words_added?: number | null;
  review_words_removed?: number | null;
  /**
   * Set by the apps from BookStatusResponse.review_queue (not sent per file,
   * so a delta refresh still sees queue moves): waiting for the next run, in
   * a running batch, or not queued.
   */
  review_queue?: ReviewQueueState | null;
}

export type ReviewQueueState = "pending" | "in_review";

/** A page waiting for an Opus review (BookStatusResponse.review_queue). */
export interface QueuedReview {
  file_id: string;
  /** True once a running batch claimed the page; false until the next run. */
  in_review: boolean;
}

/**
 * GET /api/books/:id/status answers a `since` older than this with every file,
 * since a delta that far back reads more rows than the book holds.
 */
export const STATUS_DELTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Sets each file's review_queue from the book's full queue list. */
export const withReviewQueue = (
  files: FileStatus[],
  queue: QueuedReview[],
): FileStatus[] => {
  const byId = new Map(queue.map((q) => [q.file_id, q.in_review]));
  return files.map((f) => {
    const inReview = byId.get(f.file_id);
    const state: ReviewQueueState | null =
      inReview === undefined ? null : inReview ? "in_review" : "pending";
    return f.review_queue === state ? f : { ...f, review_queue: state };
  });
};

/** Review runs start every 3 hours on the hour, UTC (apps/api wrangler.jsonc crons). */
export const REVIEW_RUN_EVERY_HOURS = 3;

/** When the next scheduled review run starts, epoch ms. */
export const nextReviewRunAt = (now: number): number => {
  const period = REVIEW_RUN_EVERY_HOURS * 3_600_000;
  return Math.floor(now / period) * period + period;
};

export type PageReviewKind =
  | "in_review"
  | "pending"
  | "reviewed"
  | "skipped"
  | "failed";

/** What the apps show about a page's Opus review; null = never reviewed or queued. */
export interface PageReviewState {
  kind: PageReviewKind;
  /** Short badge text, e.g. "Reviewed". */
  label: string;
  /** Longer line for the reader, e.g. "Reviewed 2 h ago · +3 −1 words". */
  detail: string;
}

const SKIPPED: ReadonlySet<string> = new Set([
  "skipped_hand_edited",
  "page_gone",
]);

const ago = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

/** The review fields a page (FileStatus) and a video segment share. */
export type ReviewFields = Pick<
  FileStatus,
  | "review_queue"
  | "review_status"
  | "reviewed_at"
  | "review_words_added"
  | "review_words_removed"
>;

const wordsChanged = (item: ReviewFields): string =>
  item.review_words_added == null || item.review_words_removed == null
    ? ""
    : item.review_words_added === 0 && item.review_words_removed === 0
      ? " · no changes"
      : ` · +${item.review_words_added} −${item.review_words_removed} words`;

export const reviewStateOf = ({
  item,
  now,
  noun,
}: {
  item: ReviewFields;
  now: number;
  noun: "page" | "segment";
}): PageReviewState | null => {
  if (item.review_queue === "in_review") {
    return {
      kind: "in_review",
      label: "In review",
      detail: `Opus is reviewing this ${noun}`,
    };
  }
  if (item.review_queue === "pending") {
    const at = new Date(nextReviewRunAt(now)).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
    return {
      kind: "pending",
      label: "Review pending",
      detail: `Review pending · next run ${at}`,
    };
  }
  const succeeded =
    item.review_status === "applied" || item.review_status === "no_changes";
  const lastFailed = item.review_status != null && !succeeded;
  if (item.reviewed_at != null) {
    return {
      kind: "reviewed",
      label: "Reviewed",
      detail: `Reviewed ${ago(now - item.reviewed_at)}${wordsChanged(item)}${
        lastFailed ? " · a later try failed" : ""
      }`,
    };
  }
  if (item.review_status == null) return null;
  // A successful review always reads as reviewed, even on a record that
  // lacks its time (segments reviewed before 4116883 stored none).
  if (succeeded) {
    return {
      kind: "reviewed",
      label: "Reviewed",
      detail: `Reviewed${wordsChanged(item)}`,
    };
  }
  if (SKIPPED.has(item.review_status)) {
    return {
      kind: "skipped",
      label: "Not reviewed",
      detail:
        item.review_status === "skipped_hand_edited"
          ? `Not reviewed: the ${noun} was edited by hand`
          : "Not reviewed",
    };
  }
  return { kind: "failed", label: "Review failed", detail: "Review failed" };
};

export const pageReviewState = (
  file: FileStatus,
  now: number,
): PageReviewState | null => reviewStateOf({ item: file, now, noun: "page" });

/** One file in a bulk export: metadata + transcribed text (null if none yet). */
export interface ExportFile {
  file_id: string;
  page_number: number | null;
  role: string | null;
  order_hint: number | null;
  state: FileState;
  text: string | null;
}

// --- Request bodies ---

export interface BookCreateBody {
  title: string;
  /** Optional explicit slug id (a-z0-9-); a UUID is generated if omitted. */
  id?: string;
  ocr_instructions?: string;
  /** OCR provider that runs first; omitted/null = default (inkling). */
  ocr_engine?: OcrEngine | null;
  /** Attach to an existing work; if omitted a work is auto-created from the title. */
  work_id?: string;
  /** Tags for the auto-created work (created on write); ignored when work_id is given. */
  tags?: string[];
}

export interface BookUpdateBody {
  title?: string;
  /** null clears the stored instructions. */
  ocr_instructions?: string | null;
  /** null resets to the default engine. Does not re-OCR existing pages. */
  ocr_engine?: OcrEngine | null;
  /** Reassign to a work; null unlinks (flat). */
  work_id?: string | null;
  /** Turn the Opus review on/off for pages that finish OCR from now on. */
  review_enabled?: boolean;
  /** null resets to the default effort (low). */
  review_effort?: ReviewEffort | null;
}

export interface WorkCreateBody {
  name: string;
  author?: string;
  /** Tag names; created on write if new. */
  tags?: string[];
  /** Optional explicit slug id (a-z0-9-); a UUID is generated if omitted. */
  id?: string;
}

export interface WorkUpdateBody {
  name?: string;
  /** null clears the author. */
  author?: string | null;
  /** Replaces the full tag set; tags created on write if new. */
  tags?: string[];
}

/** How to treat a work's copies when the work is deleted. */
export type WorkDeleteMode = "unlink" | "delete";

// --- Response envelopes (the api wraps payloads in { success, ... }) ---

export interface CreateBookResponse {
  success: true;
  book: Book;
}

export interface UpdateBookResponse {
  success: true;
  book: Book;
}

export interface ListBooksResponse {
  success: true;
  books: BookWithStatus[];
}

export interface FetchBookResponse {
  success: true;
  book: BookWithStatus;
}

export interface BookStatusResponse {
  success: true;
  files: FileStatus[];
  /** All of the book's files, even when `since` filtered `files`. */
  files_total: number;
  /** Every page of the book waiting for an Opus review, even when `since` filtered `files`. */
  review_queue: QueuedReview[];
}

/** A file in the cross-book recent list: its status plus the book it's in. */
export interface RecentFile extends FileStatus {
  book_id: string;
  book_title: string;
}

/** GET /api/files/recent: newest updated_at first. */
export interface RecentFilesResponse {
  success: true;
  files: RecentFile[];
}

export interface BookExportResponse {
  success: true;
  book_id: string;
  files: ExportFile[];
  /** Every file in the book at request time. Only set when `limit` is passed. */
  files_total?: number;
  /** Pass as `cursor` to fetch the next batch; null on the last batch. Only set when `limit` is passed. */
  next_cursor?: string | null;
}

export interface UploadFileResponse {
  success: true;
  file: FileRecord;
}

export interface FileUpdateBody {
  /** null clears the page number. */
  page_number: number | null;
}

export interface FileUpdateResponse {
  success: true;
  file: FileRecord;
}

export interface FileDeleteResponse {
  success: true;
  deleted: {
    file_id: string;
    r2_objects: number;
  };
}

export interface PauseBookResponse {
  success: true;
  paused: true;
}

/** Resume clears the pause and re-enqueues the book's waiting pages. */
export interface ResumeBookResponse {
  success: true;
  paused: false;
  requeued: number;
}

/** OCR is now enqueued (async); poll status/export for the result. */
export interface FileOcrResponse {
  success: true;
  file_id: string;
  state: "queued";
}

/** One exact find-and-replace edit; `old` must occur exactly once. */
export interface TextEdit {
  old: string;
  new: string;
}

/** PATCH .../files/:fileId/text */
export interface EditTextResponse {
  success: true;
  file_id: string;
  /** False when the edits left the text as it was (nothing recorded). */
  changed: boolean;
  /** History entry holding the text before this edit; null if unchanged. */
  revision_id: number | null;
  text_edited_at: number | null;
}

/** One change to a page's text; GET .../text?rev=<id> is the text before it. */
export interface TextRevision {
  id: number;
  /** "review": an applied Opus review (model set). */
  change: "edit" | "ocr" | "review";
  model: string | null;
  note: string | null;
  created_at: number;
}

/** GET .../files/:fileId/text/history (newest first). */
export interface TextHistoryResponse {
  success: true;
  file_id: string;
  text_edited_at: number | null;
  revisions: TextRevision[];
}

export interface DeleteBookResponse {
  success: true;
  deleted: {
    book_id: string;
    files: number;
    r2_objects: number;
  };
}

export interface CreateWorkResponse {
  success: true;
  work: Work;
}

export interface UpdateWorkResponse {
  success: true;
  work: Work;
}

export interface ListWorksResponse {
  success: true;
  works: WorkWithCounts[];
}

export interface FetchWorkResponse {
  success: true;
  work: Work;
}

export interface ListTagsResponse {
  success: true;
  tags: Tag[];
}

/** unlink: copies flattened (work_id -> null). delete: copies cascade-deleted. */
export interface DeleteWorkResponse {
  success: true;
  deleted: {
    work_id: string;
    mode: WorkDeleteMode;
    /** Copies unlinked (mode=unlink) or deleted (mode=delete). */
    copies: number;
  };
}

// One relevant passage to highlight, with every occurrence located as a
// [start, end) char range into HighlightResponse.text.
export interface HighlightSpan {
  text: string;
  ranges: [number, number][];
}

// Search-result highlighting: the page text the ranges index into (cleaned of
// OCR markup) plus the spans an LLM judged relevant to the query. Spans that
// couldn't be located verbatim are dropped server-side, so every range is
// safe to wrap.
export interface HighlightResponse {
  success: true;
  text: string;
  spans: HighlightSpan[];
}

// ---- lecture videos ------------------------------------------------------------
//
// YouTube lectures transcribed into timed segments (GET /llms.txt, "Videos").
// Times are epoch ms (created_at, ...) or ms from the start of the video
// (start_ms, end_ms, word_times).

export type VideoStatus = "transcribing" | "processing" | "done" | "failed";

export interface Video {
  id: string;
  youtube_id: string;
  url: string;
  title: string;
  channel: string | null;
  duration_ms: number;
  published_at: number | null;
  status: VideoStatus;
  /** Why it failed (status failed). */
  error: string | null;
  work_id: string | null;
  segment_count: number;
  word_count: number;
  /** Opus review on (the default). */
  review_enabled: boolean;
  /** ElevenLabs transcription; null until it is done. */
  transcribe_cost_usd: number | null;
  /** Opus review of its segments so far; null until one is billed. */
  review_cost_usd: number | null;
  created_at: number;
  updated_at: number;
}

export interface VideoChapter {
  start_ms: number;
  title: string;
}

/** What a video has cost: its transcription plus its segments' reviews. */
export interface VideoCost {
  totalUsd: number;
  transcribeUsd: number;
  reviewUsd: number;
}

/** Null while nothing has been billed for the video. */
export const videoCost = (
  video: Pick<Video, "transcribe_cost_usd" | "review_cost_usd">,
): VideoCost | null => {
  // An older API sends no review_cost_usd.
  const review = video.review_cost_usd ?? null;
  if (video.transcribe_cost_usd === null && review === null) return null;
  const transcribeUsd = video.transcribe_cost_usd ?? 0;
  const reviewUsd = review ?? 0;
  return { totalUsd: transcribeUsd + reviewUsd, transcribeUsd, reviewUsd };
};

/** A video's spend, to the cent: "$0.26". */
export const usd2 = (n: number): string => `$${n.toFixed(2)}`;

/** One segment's spend, to a hundredth of a cent: "$0.0042". */
export const usd4 = (n: number): string => `$${n.toFixed(4)}`;

/**
 * "$0.26 ($0.18 transcription + $0.08 review)", or the one kind alone when
 * only one was billed ("$0.18 transcription").
 */
export const videoCostDetail = (cost: VideoCost): string => {
  const parts = [
    cost.transcribeUsd > 0 ? `${usd2(cost.transcribeUsd)} transcription` : null,
    cost.reviewUsd > 0 ? `${usd2(cost.reviewUsd)} review` : null,
  ].filter((part): part is string => part !== null);
  if (parts.length < 2) return parts[0] ?? usd2(cost.totalUsd);
  return `${usd2(cost.totalUsd)} (${parts.join(" + ")})`;
};

export interface VideoDetail extends Video {
  chapters: VideoChapter[] | null;
}

/**
 * One transcript segment. Its id never changes and its boundaries are never
 * recomputed, through hand edits and reviews.
 */
export interface SegmentSummary {
  id: string;
  /** Position in the video, from 0. */
  idx: number;
  start_ms: number;
  end_ms: number;
  chapter_idx: number | null;
  speaker: string | null;
  text: string;
  text_edited_at: number | null;
  review_status: PageReviewStatus | null;
  reviewed_at: number | null;
  review_words_added: number | null;
  review_words_removed: number | null;
  review_cost_usd: number | null;
  updated_at: number;
}

export interface Segment extends SegmentSummary {
  /** [start0, end0, start1, end1, ...]: word i of the text is pair i. */
  word_times: number[];
  /** Indexes of words the speech model was unsure of. */
  uncertain: number[];
}

export interface QueuedSegment {
  segment_id: string;
  in_review: boolean;
}

export interface VideoCreateBody {
  url: string;
  work_id?: string | null;
}

export interface VideoUpdateBody {
  title?: string;
  work_id?: string | null;
  review_enabled?: boolean;
}

export interface CreateVideoResponse {
  success: true;
  video: Video;
}

/** 409 body of POST /api/videos. */
export interface VideoExistsResponse {
  success: false;
  error: string;
  video_id: string;
}

export interface ListVideosResponse {
  success: true;
  videos: Video[];
}

export interface FetchVideoResponse {
  success: true;
  video: VideoDetail;
  segments: SegmentSummary[];
  review_queue: QueuedSegment[];
}

export interface UpdateVideoResponse {
  success: true;
  video: Video;
}

export interface DeleteVideoResponse {
  success: true;
  segments_deleted: number;
}

export interface RetryVideoResponse {
  success: true;
  video: Video;
}

export interface QueueVideoReviewResponse {
  success: true;
  queued: number;
  skipped_hand_edited: number;
  already_queued: number;
}

export interface ListSegmentsResponse {
  success: true;
  segments: Segment[];
  next_from: number | null;
}

export interface FetchSegmentResponse {
  success: true;
  segment: Segment;
}

export interface EditSegmentTextResponse {
  success: true;
  changed: boolean;
  revision_id: number | null;
  segment: Segment;
}

export interface SegmentRevision {
  id: number;
  change: "edit" | "review";
  model: string | null;
  note: string | null;
  created_at: number;
}

export interface SegmentHistoryResponse {
  success: true;
  segment_id: string;
  text_edited_at: number | null;
  revisions: SegmentRevision[];
}

/** "4:05", "23:14", "1:02:03". */
export const formatTimestamp = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
};

/** A link that opens the video at `ms` (whole seconds, as YouTube takes them). */
export const youtubeAt = ({
  youtubeId,
  ms,
}: {
  youtubeId: string;
  ms: number;
}): string =>
  `https://youtu.be/${youtubeId}?t=${Math.max(0, Math.floor(ms / 1000))}`;

/** The work picker's hint on Add video. */
export const VIDEO_WORK_HINT =
  "Link this video to a work (optional): its segments then show under that work in search.";

export const VIDEO_STATUS_LABEL: Record<VideoStatus, string> = {
  transcribing: "Transcribing",
  processing: "Processing",
  done: "Ready",
  failed: "Failed",
};

/** A segment's review badge, as pageReviewState for pages. */
export const segmentReviewState = ({
  segment,
  queue,
  now,
}: {
  segment: SegmentSummary;
  queue: ReadonlyMap<string, boolean>;
  now: number;
}): PageReviewState | null => {
  const inReview = queue.get(segment.id);
  const reviewQueue: ReviewQueueState | null =
    inReview === undefined ? null : inReview ? "in_review" : "pending";
  return reviewStateOf({
    item: { ...segment, review_queue: reviewQueue },
    now,
    noun: "segment",
  });
};

// ---- search -------------------------------------------------------------------

/** The Meilisearch index of lecture segments (pages are in "books"). */
export const SEGMENT_INDEX = "segments";

export interface SegmentHit {
  /** Chunk id; unique per result. */
  id: string;
  segment_id: string;
  segment_idx: number;
  video_id: string;
  youtube_id: string;
  start_ms: number;
  video_title: string;
  work_name: string | null;
  /** The matched chunk, and the whole segment. */
  text: string;
  segment_text: string;
  _formatted?: { text?: string };
}

/**
 * The body of POST /indexes/segments/search: the same hybrid search the apps
 * run on pages. Sent as its own request so a read key without access to
 * `segments` only loses the video hits, never the page results.
 */
export const segmentSearchBody = ({
  query,
  limit,
}: {
  query: string;
  limit: number;
}) => ({
  q: query,
  limit,
  hybrid: { embedder: "cfbge", semanticRatio: 0.5 },
  rankingScoreThreshold: 0.5,
  attributesToCrop: ["text"],
  cropLength: 40,
  attributesToRetrieve: [
    "id",
    "segment_id",
    "segment_idx",
    "video_id",
    "youtube_id",
    "start_ms",
    "video_title",
    "work_name",
    "text",
    "segment_text",
  ],
});
