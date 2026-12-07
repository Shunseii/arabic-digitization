// Lecture videos: add a YouTube video (it is transcribed and split into
// segments in the background, see videos/workflow.ts), list, read, update,
// delete, retry a failed one, and queue its segments for the Opus review.

import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api";
import { type EndpointHandler, WorkerContext } from "../http/context";
import {
  Conflict,
  conflict,
  NotFound,
  notFound,
  Unprocessable,
  unprocessable,
  VideoExists,
} from "../http/errors";
import { respond } from "../http/respond";
import {
  deleteDocsByVideo,
  filterEquals,
  patchDocsByFilter,
  SEGMENT_INDEX,
} from "../lib/meili";
import { videoKeys } from "../videos/ingest";
import {
  MAX_VIDEO_MS,
  QueuedSegment,
  SEGMENT_SUMMARY_COLUMNS,
  SegmentSummary,
  toVideo,
  toVideoDetail,
  VIDEO_COLUMNS,
  Video,
  VideoDetail,
  type VideoRow,
} from "../videos/schemas";
import { makeVideoSources } from "../videos/sources";
import { videoInstanceId } from "../videos/workflow";
import {
  parseChapters,
  parseIsoDuration,
  parseYoutubeId,
  watchUrl,
} from "../videos/youtube";

const VideoParams = { videoId: Schema.String };

function startIngest({
  env,
  videoId,
}: {
  env: Env;
  videoId: string;
}): Effect.Effect<void> {
  return Effect.promise(() =>
    env.VIDEO_WORKFLOW.create({
      id: videoInstanceId({ videoId, at: Date.now() }),
      params: { videoId },
    }),
  ).pipe(Effect.asVoid);
}

const readVideo = ({ env, videoId }: { env: Env; videoId: string }) =>
  Effect.promise(() =>
    env.DB.prepare(`SELECT ${VIDEO_COLUMNS} FROM videos WHERE id = ?`)
      .bind(videoId)
      .first<VideoRow>(),
  );

// ---- add ------------------------------------------------------------------------

export const VideoCreate = HttpApiEndpoint.post("videoCreate", "/api/videos", {
  payload: Schema.Struct({
    url: Schema.String.annotate({
      description:
        "A YouTube link (watch, youtu.be, shorts, live, embed) or a bare video id",
      examples: ["https://youtu.be/ti0Ovt6M0-k"],
    }),
    work_id: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
      description: "The work this video belongs to (optional)",
    }),
  }),
  success: Schema.Struct({ success: Schema.Boolean, video: Video }).pipe(
    HttpApiSchema.status(201),
  ),
  error: [NotFound, VideoExists, Unprocessable],
}).annotate(
  OpenApi.Summary,
  "Add a YouTube video (transcribed in the background)",
);

export const videoCreate: EndpointHandler<typeof VideoCreate> = ({ payload }) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const youtubeId = parseYoutubeId(payload.url);
    if (!youtubeId) {
      return yield* unprocessable("Not a YouTube video link");
    }
    const workId = payload.work_id ?? null;
    const [existing, work] = yield* Effect.promise(() =>
      env.DB.batch<{ id: string }>([
        env.DB.prepare("SELECT id FROM videos WHERE youtube_id = ?").bind(
          youtubeId,
        ),
        env.DB.prepare("SELECT id FROM works WHERE id = ?").bind(workId),
      ]),
    );
    const existingId = existing?.results[0]?.id;
    if (existingId) {
      return yield* new VideoExists({
        success: false,
        error: "This video was already added",
        video_id: existingId,
      });
    }
    if (workId && !work?.results.length) {
      return yield* notFound(`Work '${workId}' not found`);
    }

    const metadata = yield* makeVideoSources(env)
      .youtubeVideo(youtubeId)
      .pipe(Effect.orDie);
    if (!metadata) {
      return yield* notFound("YouTube has no public video with this id");
    }
    const durationMs = parseIsoDuration(metadata.duration);
    if (metadata.liveBroadcastContent !== "none" || !durationMs) {
      return yield* unprocessable(
        "Live streams and upcoming videos can't be transcribed; add it once it has been published",
      );
    }
    if (durationMs > MAX_VIDEO_MS) {
      return yield* unprocessable(
        `Videos over ${MAX_VIDEO_MS / 3_600_000} hours aren't accepted`,
      );
    }

    const now = Date.now();
    const row: VideoRow & { chapters: string | null } = {
      id: crypto.randomUUID(),
      youtube_id: youtubeId,
      url: watchUrl(youtubeId),
      title: metadata.title,
      channel: metadata.channel,
      duration_ms: durationMs,
      published_at: metadata.publishedAt,
      status: "transcribing",
      error: null,
      work_id: workId,
      segment_count: 0,
      word_count: 0,
      review_enabled: 1,
      transcribe_cost_usd: null,
      review_cost_usd: null,
      created_at: now,
      updated_at: now,
      chapters: null,
    };
    const chapters = parseChapters({
      description: metadata.description,
      durationMs,
    });
    row.chapters = chapters ? JSON.stringify(chapters) : null;
    const inserted = yield* Effect.tryPromise({
      try: () =>
        env.DB.prepare(
          `INSERT INTO videos (id, youtube_id, url, title, channel, duration_ms, published_at,
                               chapters, status, work_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'transcribing', ?, ?, ?)`,
        )
          .bind(
            row.id,
            row.youtube_id,
            row.url,
            row.title,
            row.channel,
            row.duration_ms,
            row.published_at,
            row.chapters,
            row.work_id,
            now,
            now,
          )
          .run(),
      catch: (error) => error,
    }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error instanceof Error && /UNIQUE/i.test(error.message),
        () => Effect.succeed(false),
      ),
      Effect.orDie,
    );
    if (!inserted) {
      const raced = yield* Effect.promise(() =>
        env.DB.prepare("SELECT id FROM videos WHERE youtube_id = ?")
          .bind(youtubeId)
          .first<{ id: string }>(),
      );
      return yield* new VideoExists({
        success: false,
        error: "This video was already added",
        video_id: raced?.id ?? "",
      });
    }
    yield* startIngest({ env, videoId: row.id });

    return respond({
      endpoint: VideoCreate,
      status: 201,
      body: { success: true, video: toVideo(row) },
    });
  });

// ---- list -----------------------------------------------------------------------

export const VideoList = HttpApiEndpoint.get("videoList", "/api/videos", {
  query: {
    work: Schema.optionalKey(Schema.String).annotate({
      description: "Only the videos of this work",
    }),
  },
  success: Schema.Struct({
    success: Schema.Boolean,
    videos: Schema.Array(Video),
  }),
}).annotate(OpenApi.Summary, "List videos, newest first");

export const videoList: EndpointHandler<typeof VideoList> = ({ query }) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const statement = query.work
      ? env.DB.prepare(
          `SELECT ${VIDEO_COLUMNS} FROM videos WHERE work_id = ? ORDER BY created_at DESC`,
        ).bind(query.work)
      : env.DB.prepare(
          `SELECT ${VIDEO_COLUMNS} FROM videos ORDER BY created_at DESC`,
        );
    const { results } = yield* Effect.promise(() => statement.all<VideoRow>());
    return respond({
      endpoint: VideoList,
      body: { success: true, videos: results.map(toVideo) },
    });
  });

// ---- detail ---------------------------------------------------------------------

export const VideoFetch = HttpApiEndpoint.get(
  "videoFetch",
  "/api/videos/:videoId",
  {
    params: VideoParams,
    success: Schema.Struct({
      success: Schema.Boolean,
      video: VideoDetail,
      segments: Schema.Array(SegmentSummary).annotate({
        description:
          "The whole transcript in order, without word timings (GET .../segments has them)",
      }),
      review_queue: Schema.Array(QueuedSegment).annotate({
        description: "Segments waiting for the Opus review or in a batch",
      }),
    }),
    error: NotFound,
  },
).annotate(OpenApi.Summary, "A video with its transcript segments");

export const videoFetch: EndpointHandler<typeof VideoFetch> = ({ params }) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const [videoResult, segmentResult, queueResult] = yield* Effect.promise(
      () =>
        env.DB.batch<unknown>([
          env.DB.prepare(
            `SELECT ${VIDEO_COLUMNS}, chapters FROM videos WHERE id = ?`,
          ).bind(params.videoId),
          env.DB.prepare(
            `SELECT ${SEGMENT_SUMMARY_COLUMNS} FROM video_segments WHERE video_id = ? ORDER BY idx`,
          ).bind(params.videoId),
          env.DB.prepare(
            "SELECT segment_id, instance_id IS NOT NULL AS in_review FROM segment_review_queue WHERE video_id = ?",
          ).bind(params.videoId),
        ]),
    );
    const video = videoResult?.results[0] as
      | (VideoRow & { chapters: string | null })
      | undefined;
    if (!video) return yield* notFound(`Video '${params.videoId}' not found`);
    const queued = (queueResult?.results ?? []) as {
      segment_id: string;
      in_review: number;
    }[];
    return respond({
      endpoint: VideoFetch,
      body: {
        success: true,
        video: toVideoDetail(video),
        segments: (segmentResult?.results ??
          []) as (typeof SegmentSummary.Type)[],
        review_queue: queued.map((q) => ({
          segment_id: q.segment_id,
          in_review: q.in_review === 1,
        })),
      },
    });
  });

// ---- update ---------------------------------------------------------------------

export const VideoUpdate = HttpApiEndpoint.patch(
  "videoUpdate",
  "/api/videos/:videoId",
  {
    params: VideoParams,
    payload: Schema.Struct({
      title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      work_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      review_enabled: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Turning it on doesn't queue anything by itself; POST .../review does",
      }),
    }).check(
      Schema.makeFilter(
        (body: object) =>
          Object.keys(body).length > 0 || "At least one field must be provided",
      ),
    ),
    success: Schema.Struct({ success: Schema.Boolean, video: Video }),
    error: NotFound,
  },
).annotate(
  OpenApi.Summary,
  "Rename a video, link it to a work, or switch its review",
);

export const videoUpdate: EndpointHandler<typeof VideoUpdate> = ({
  params,
  payload,
}) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const current = yield* readVideo({ env, videoId: params.videoId });
    if (!current) return yield* notFound(`Video '${params.videoId}' not found`);
    if (payload.work_id) {
      const work = yield* Effect.promise(() =>
        env.DB.prepare("SELECT id FROM works WHERE id = ?")
          .bind(payload.work_id)
          .first(),
      );
      if (!work) return yield* notFound(`Work '${payload.work_id}' not found`);
    }
    const sets: string[] = [];
    const binds: (string | number | null)[] = [];
    if (payload.title !== undefined) {
      sets.push("title = ?");
      binds.push(payload.title);
    }
    if (payload.work_id !== undefined) {
      sets.push("work_id = ?");
      binds.push(payload.work_id);
    }
    if (payload.review_enabled !== undefined) {
      sets.push("review_enabled = ?");
      binds.push(payload.review_enabled ? 1 : 0);
    }
    const now = Date.now();
    yield* Effect.promise(() =>
      env.DB.prepare(
        `UPDATE videos SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`,
      )
        .bind(...binds, now, params.videoId)
        .run(),
    );
    const video = { ...current, updated_at: now };
    if (payload.title !== undefined) video.title = payload.title;
    if (payload.work_id !== undefined) video.work_id = payload.work_id;
    if (payload.review_enabled !== undefined) {
      video.review_enabled = payload.review_enabled ? 1 : 0;
    }

    // The title and work fields are copied onto every segment chunk.
    if (payload.title !== undefined || payload.work_id !== undefined) {
      yield* Effect.promise(async () => {
        const work = video.work_id
          ? await env.DB.prepare("SELECT name, author FROM works WHERE id = ?")
              .bind(video.work_id)
              .first<{ name: string; author: string | null }>()
          : null;
        const { results: tags } = video.work_id
          ? await env.DB.prepare(
              "SELECT t.name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE wt.work_id = ?",
            )
              .bind(video.work_id)
              .all<{ name: string }>()
          : { results: [] };
        await patchDocsByFilter({
          env,
          index: SEGMENT_INDEX,
          filter: filterEquals({ attribute: "video_id", value: video.id }),
          fields: {
            video_title: video.title,
            work_id: video.work_id,
            work_name: work?.name ?? null,
            author: work?.author ?? null,
            tags: tags.map((t) => t.name),
          },
        }).catch((error: unknown) =>
          console.warn(
            JSON.stringify({ kind: "video_search_sync", error: String(error) }),
          ),
        );
      });
    }
    return respond({
      endpoint: VideoUpdate,
      body: { success: true, video: toVideo(video) },
    });
  });

// ---- delete ---------------------------------------------------------------------

export const VideoDelete = HttpApiEndpoint.delete(
  "videoDelete",
  "/api/videos/:videoId",
  {
    params: VideoParams,
    success: Schema.Struct({
      success: Schema.Boolean,
      segments_deleted: Schema.Int,
    }),
    error: NotFound,
  },
).annotate(
  OpenApi.Summary,
  "Delete a video, its segments, their history and search entries",
);

export const videoDelete: EndpointHandler<typeof VideoDelete> = ({ params }) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const video = yield* readVideo({ env, videoId: params.videoId });
    if (!video) return yield* notFound(`Video '${params.videoId}' not found`);
    // Review records and spend stay: they are what was paid.
    const results = yield* Effect.promise(() =>
      env.DB.batch([
        env.DB.prepare(
          "DELETE FROM segment_review_queue WHERE video_id = ?",
        ).bind(params.videoId),
        env.DB.prepare("DELETE FROM segment_revisions WHERE video_id = ?").bind(
          params.videoId,
        ),
        env.DB.prepare("DELETE FROM video_segments WHERE video_id = ?").bind(
          params.videoId,
        ),
        env.DB.prepare("DELETE FROM videos WHERE id = ?").bind(params.videoId),
      ]),
    );
    yield* Effect.promise(async () => {
      await env.BUCKET.delete(videoKeys(params.videoId).transcript);
      await deleteDocsByVideo({ env, videoId: params.videoId }).catch(
        (error: unknown) =>
          console.warn(
            JSON.stringify({
              kind: "video_search_delete",
              error: String(error),
            }),
          ),
      );
    });
    return respond({
      endpoint: VideoDelete,
      body: {
        success: true,
        segments_deleted: results[2]?.meta.changes ?? 0,
      },
    });
  });

// ---- retry ----------------------------------------------------------------------

export const VideoRetry = HttpApiEndpoint.post(
  "videoRetry",
  "/api/videos/:videoId/retry",
  {
    params: VideoParams,
    success: Schema.Struct({ success: Schema.Boolean, video: Video }).pipe(
      HttpApiSchema.status(202),
    ),
    error: [NotFound, Conflict],
  },
).annotate(
  OpenApi.Summary,
  "Run a failed video's ingest again (a stored transcript is reused)",
);

export const videoRetry: EndpointHandler<typeof VideoRetry> = ({ params }) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const video = yield* readVideo({ env, videoId: params.videoId });
    if (!video) return yield* notFound(`Video '${params.videoId}' not found`);
    if (video.status !== "failed") {
      return yield* conflict(
        `Video is '${video.status}'; only a failed video can be retried`,
      );
    }
    const now = Date.now();
    yield* Effect.promise(() =>
      env.DB.prepare(
        `UPDATE videos SET status = CASE WHEN transcript_key IS NULL THEN 'transcribing' ELSE 'processing' END,
                error = NULL, updated_at = ? WHERE id = ?`,
      )
        .bind(now, params.videoId)
        .run(),
    );
    yield* startIngest({ env, videoId: params.videoId });
    const updated = yield* readVideo({ env, videoId: params.videoId });
    return respond({
      endpoint: VideoRetry,
      status: 202,
      body: { success: true, video: toVideo(updated ?? video) },
    });
  });

// ---- review ---------------------------------------------------------------------

export const VideoReview = HttpApiEndpoint.post(
  "videoReview",
  "/api/videos/:videoId/review",
  {
    params: VideoParams,
    payload: [
      Schema.Struct({
        all: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "Every segment, already-reviewed ones included, even with the video's review off (a one-off)",
          }),
        ),
        segment_ids: Schema.optionalKey(
          Schema.Array(Schema.String)
            .check(Schema.isMinLength(1), Schema.isMaxLength(500))
            .annotate({
              description:
                "Only these segments (a one-off, like all), reviewed or not",
            }),
        ),
      }),
      Schema.Null,
    ],
    success: Schema.Struct({
      success: Schema.Boolean,
      queued: Schema.Int,
      skipped_hand_edited: Schema.Int,
      already_queued: Schema.Int,
    }),
    error: [NotFound, Conflict],
  },
).annotate(OpenApi.Summary, "Queue a video's segments for the Opus review");

export const videoReview: EndpointHandler<typeof VideoReview> = ({
  params,
  payload,
}) =>
  Effect.gen(function* () {
    const { env } = yield* WorkerContext;
    const ids = payload?.segment_ids ?? null;
    const oneOff = payload?.all === true || ids !== null;
    const video = yield* Effect.promise(() =>
      env.DB.prepare("SELECT review_enabled, status FROM videos WHERE id = ?")
        .bind(params.videoId)
        .first<{ review_enabled: number; status: string }>(),
    );
    if (!video) return yield* notFound(`Video '${params.videoId}' not found`);
    if (!oneOff && video.review_enabled !== 1) {
      return yield* conflict(
        "Review is off for this video; PATCH it with review_enabled: true first, or pass all: true for a one-off",
      );
    }
    // Without all or segment_ids: the segments never reviewed. With all:
    // every segment. With segment_ids: those.
    const scope = ids
      ? `s.video_id = ? AND s.id IN (${ids.map(() => "?").join(", ")})`
      : payload?.all === true
        ? "s.video_id = ?"
        : "s.video_id = ? AND s.reviewed_at IS NULL";
    const scopeBinds = [params.videoId, ...(ids ?? [])];
    const requested = oneOff ? 1 : 0;
    const now = Date.now();
    const [counts, , inserted] = yield* Effect.promise(() =>
      env.DB.batch([
        env.DB.prepare(
          `SELECT COALESCE(SUM(s.text_edited_at IS NOT NULL), 0) AS hand_edited,
                  COALESCE(SUM(s.text_edited_at IS NULL AND q.segment_id IS NOT NULL), 0) AS already_queued
             FROM video_segments s LEFT JOIN segment_review_queue q ON q.segment_id = s.id
            WHERE ${scope}`,
        ).bind(...scopeBinds),
        env.DB.prepare(
          `UPDATE segment_review_queue SET requested = 1, attempts = 0
            WHERE ? = 1 AND instance_id IS NULL AND requested = 0
              AND segment_id IN (SELECT s.id FROM video_segments s WHERE ${scope})`,
        ).bind(requested, ...scopeBinds),
        env.DB.prepare(
          `INSERT OR IGNORE INTO segment_review_queue (segment_id, video_id, queued_at, attempts, requested)
           SELECT s.id, s.video_id, ?, 0, ? FROM video_segments s
            WHERE ${scope} AND s.text_edited_at IS NULL`,
        ).bind(now, requested, ...scopeBinds),
      ]),
    );
    const left = counts?.results[0] as
      | { hand_edited: number; already_queued: number }
      | undefined;
    return respond({
      endpoint: VideoReview,
      body: {
        success: true,
        queued: inserted?.meta.changes ?? 0,
        skipped_hand_edited: left?.hand_edited ?? 0,
        already_queued: left?.already_queued ?? 0,
      },
    });
  });
