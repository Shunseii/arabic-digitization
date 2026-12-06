// A video's transcript segments with their word timings (paged, for readers
// such as Midad), one segment or an earlier version of it, hand edits, and
// a segment's history. Segment ids and boundaries never change; an edit
// changes the text, and the word timings follow it (videos/align.ts).

import { Effect, Schema } from "effect";
import { HttpApiEndpoint, OpenApi } from "effect/http-api";
import { liveLayer, SegmentSearch } from "../effect/services";
import { type EndpointHandler, WorkerContext } from "../http/context";
import {
  BadRequest,
  badRequest,
  Conflict,
  conflict,
  EditNotApplied,
  NotFound,
  notFound,
  Unprocessable,
  unprocessable,
} from "../http/errors";
import { respond } from "../http/respond";
import {
  SEGMENT_COLUMNS,
  Segment,
  type SegmentRow,
  toSegment,
} from "../videos/schemas";
import { segmentDocs } from "../videos/search";
import { nextSegmentText } from "../videos/segmentText";
import { applyEdits } from "./fileTextEdit";

const SegmentParams = { videoId: Schema.String, segmentId: Schema.String };

export const SEGMENTS_DEFAULT_LIMIT = 50;
export const SEGMENTS_MAX_LIMIT = 100;

// ---- paged list -----------------------------------------------------------------

export const SegmentList = HttpApiEndpoint.get(
  "segmentList",
  "/api/videos/:videoId/segments",
  {
    params: { videoId: Schema.String },
    query: {
      from: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "First segment idx (default 0)",
        }),
      ),
      limit: Schema.optionalKey(
        Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(1),
          Schema.isLessThanOrEqualTo(SEGMENTS_MAX_LIMIT),
        ).annotate({
          description: `Segments per page (default ${SEGMENTS_DEFAULT_LIMIT}, max ${SEGMENTS_MAX_LIMIT})`,
        }),
      ),
    },
    success: Schema.Struct({
      success: Schema.Boolean,
      segments: Schema.Array(Segment),
      next_from: Schema.NullOr(Schema.Int).annotate({
        description: "Pass as `from` for the next page; null on the last",
      }),
    }),
    error: NotFound,
  },
).annotate(
  OpenApi.Summary,
  "A video's segments with word timings, in order (paged)",
);

export const segmentList: EndpointHandler<typeof SegmentList> = ({
  params,
  query,
}) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const from = query.from ?? 0;
    const limit = query.limit ?? SEGMENTS_DEFAULT_LIMIT;
    const [videoResult, segmentResult] = yield* Effect.promise(() =>
      env.DB.batch<unknown>([
        env.DB.prepare("SELECT id FROM videos WHERE id = ?").bind(
          params.videoId,
        ),
        env.DB.prepare(
          `SELECT ${SEGMENT_COLUMNS} FROM video_segments
            WHERE video_id = ? AND idx >= ? ORDER BY idx LIMIT ?`,
        ).bind(params.videoId, from, limit + 1),
      ]),
    );
    if (!videoResult?.results.length) {
      return yield* notFound(`Video '${params.videoId}' not found`);
    }
    const rows = (segmentResult?.results ?? []) as SegmentRow[];
    const page = rows.slice(0, limit);
    return respond({
      endpoint: SegmentList,
      body: {
        success: true,
        segments: page.map(toSegment),
        next_from: rows.length > limit ? (rows[limit]?.idx ?? null) : null,
      },
    });
  });

// ---- one segment ----------------------------------------------------------------

export const SegmentFetch = HttpApiEndpoint.get(
  "segmentFetch",
  "/api/videos/:videoId/segments/:segmentId",
  {
    params: SegmentParams,
    query: {
      rev: Schema.optionalKey(
        Schema.Int.annotate({
          description:
            "A revision id from .../history: the segment as it was just before that change",
        }),
      ),
    },
    success: Schema.Struct({ success: Schema.Boolean, segment: Segment }),
    error: NotFound,
  },
).annotate(
  OpenApi.Summary,
  "One segment with word timings (or an earlier version)",
);

interface RevisionRow {
  prev_text: string;
  prev_times: string;
  prev_uncertain: string | null;
}

export const segmentFetch: EndpointHandler<typeof SegmentFetch> = ({
  params,
  query,
}) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const [segmentResult, revisionResult] = yield* Effect.promise(() =>
      env.DB.batch<unknown>([
        env.DB.prepare(
          `SELECT ${SEGMENT_COLUMNS} FROM video_segments WHERE id = ? AND video_id = ?`,
        ).bind(params.segmentId, params.videoId),
        env.DB.prepare(
          "SELECT prev_text, prev_times, prev_uncertain FROM segment_revisions WHERE id = ? AND segment_id = ?",
        ).bind(query.rev ?? -1, params.segmentId),
      ]),
    );
    const row = segmentResult?.results[0] as SegmentRow | undefined;
    if (!row) return yield* notFound(`Segment '${params.segmentId}' not found`);
    if (query.rev === undefined) {
      return respond({
        endpoint: SegmentFetch,
        body: { success: true, segment: toSegment(row) },
      });
    }
    const revision = revisionResult?.results[0] as RevisionRow | undefined;
    if (!revision) return yield* notFound(`Revision ${query.rev} not found`);
    return respond({
      endpoint: SegmentFetch,
      body: {
        success: true,
        segment: toSegment({
          ...row,
          text: revision.prev_text,
          word_times: revision.prev_times,
          uncertain: revision.prev_uncertain,
        }),
      },
    });
  });

// ---- hand edit ------------------------------------------------------------------

const TextEdit = Schema.Struct({
  old: Schema.String.annotate({
    description:
      "Exact text to replace; must occur exactly once in the segment",
  }),
  new: Schema.String,
});

export const SegmentTextEdit = HttpApiEndpoint.patch(
  "segmentTextEdit",
  "/api/videos/:videoId/segments/:segmentId/text",
  {
    params: SegmentParams,
    payload: Schema.Struct({
      edits: Schema.optionalKey(
        Schema.Array(TextEdit).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(200),
        ),
      ),
      text: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "The whole new text (instead of edits), e.g. to restore a revision",
        }),
      ),
      note: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(500)).annotate({
          description: "Why, or who made it (kept in the segment's history)",
        }),
      ),
    }),
    success: Schema.Struct({
      success: Schema.Boolean,
      changed: Schema.Boolean,
      revision_id: Schema.NullOr(Schema.Int),
      segment: Segment,
    }),
    error: [BadRequest, NotFound, Conflict, EditNotApplied, Unprocessable],
  },
).annotate(
  OpenApi.Summary,
  "Edit a segment's text (word timings follow; the review then skips it)",
);

export const segmentTextEdit: EndpointHandler<typeof SegmentTextEdit> = ({
  params,
  payload,
}) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    if ((payload.edits === undefined) === (payload.text === undefined)) {
      return yield* badRequest("Pass either edits or text");
    }
    const row = yield* Effect.promise(() =>
      env.DB.prepare(
        `SELECT ${SEGMENT_COLUMNS} FROM video_segments WHERE id = ? AND video_id = ?`,
      )
        .bind(params.segmentId, params.videoId)
        .first<SegmentRow>(),
    );
    if (!row) return yield* notFound(`Segment '${params.segmentId}' not found`);

    let edited = payload.text ?? row.text;
    if (payload.edits) {
      const result = applyEdits({ text: row.text, edits: payload.edits });
      if (!result.ok) {
        return yield* new EditNotApplied({
          success: false,
          error: `Edit ${result.index} ${result.reason}; nothing was applied`,
          failed_edit: result.index,
          reason: result.reason,
        });
      }
      edited = result.text;
    }
    const next = nextSegmentText({ current: row, text: edited });
    if (next.words === 0) {
      return yield* unprocessable("A segment can't be left empty");
    }
    if (next.text === row.text) {
      return respond({
        endpoint: SegmentTextEdit,
        body: {
          success: true,
          changed: false,
          revision_id: null,
          segment: toSegment(row),
        },
      });
    }

    // Both conditional on the text that was read, so a review or another
    // edit landing in between is never overwritten (409 instead).
    const now = Date.now();
    const [revision, update] = yield* Effect.promise(() =>
      env.DB.batch([
        env.DB.prepare(
          `INSERT INTO segment_revisions
             (segment_id, video_id, change, note, prev_text, prev_times, prev_uncertain, created_at)
           SELECT ?, ?, 'edit', ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM video_segments WHERE id = ? AND text = ?)`,
        ).bind(
          params.segmentId,
          params.videoId,
          payload.note ?? null,
          row.text,
          row.word_times,
          row.uncertain,
          now,
          params.segmentId,
          row.text,
        ),
        env.DB.prepare(
          `UPDATE video_segments
              SET text = ?, word_times = ?, uncertain = ?, text_edited_at = ?, updated_at = ?
            WHERE id = ? AND text = ?`,
        ).bind(
          next.text,
          next.wordTimes,
          next.uncertain,
          now,
          now,
          params.segmentId,
          row.text,
        ),
      ]),
    );
    if (!update?.meta.changes) {
      return yield* conflict(
        "The segment changed while editing; re-read it and retry",
      );
    }
    const segment: SegmentRow = {
      ...row,
      text: next.text,
      word_times: next.wordTimes,
      uncertain: next.uncertain,
      text_edited_at: now,
      updated_at: now,
    };
    yield* Effect.gen(function* () {
      const search = yield* SegmentSearch;
      const docs = yield* segmentDocs({ segmentIds: [params.segmentId] });
      yield* search.upsert(docs);
    }).pipe(
      Effect.provide(liveLayer(env)),
      Effect.catch((error) =>
        Effect.sync(() =>
          console.warn(
            JSON.stringify({
              kind: "segment_search_sync",
              error: String(error),
            }),
          ),
        ),
      ),
    );
    return respond({
      endpoint: SegmentTextEdit,
      body: {
        success: true,
        changed: true,
        revision_id: revision?.meta.last_row_id ?? null,
        segment: toSegment(segment),
      },
    });
  });

// ---- history --------------------------------------------------------------------

const Revision = Schema.Struct({
  id: Schema.Int,
  change: Schema.Literals(["edit", "review"]),
  model: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
});

export const SegmentHistory = HttpApiEndpoint.get(
  "segmentHistory",
  "/api/videos/:videoId/segments/:segmentId/history",
  {
    params: SegmentParams,
    success: Schema.Struct({
      success: Schema.Boolean,
      segment_id: Schema.String,
      text_edited_at: Schema.NullOr(Schema.Int),
      revisions: Schema.Array(Revision),
    }),
    error: NotFound,
  },
).annotate(OpenApi.Summary, "The changes to a segment's text, newest first");

export const segmentHistory: EndpointHandler<typeof SegmentHistory> = ({
  params,
}) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const [segmentResult, revisionResult] = yield* Effect.promise(() =>
      env.DB.batch<unknown>([
        env.DB.prepare(
          "SELECT text_edited_at FROM video_segments WHERE id = ? AND video_id = ?",
        ).bind(params.segmentId, params.videoId),
        env.DB.prepare(
          `SELECT id, change, model, note, created_at FROM segment_revisions
            WHERE segment_id = ? ORDER BY created_at DESC, id DESC`,
        ).bind(params.segmentId),
      ]),
    );
    const segment = segmentResult?.results[0] as
      | { text_edited_at: number | null }
      | undefined;
    if (!segment) {
      return yield* notFound(`Segment '${params.segmentId}' not found`);
    }
    return respond({
      endpoint: SegmentHistory,
      body: {
        success: true,
        segment_id: params.segmentId,
        text_edited_at: segment.text_edited_at,
        revisions: (revisionResult?.results ?? []) as (typeof Revision.Type)[],
      },
    });
  });
