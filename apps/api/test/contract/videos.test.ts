// Lecture videos over HTTP: every /api/videos route with the D1 rows it reads
// and writes, and proof that adding videos (segments, their review queue and
// reviews, transcription spend) leaves the page routes reading exactly the
// rows they read before. Its own harness, so its seeds stay out of the others.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./harness";
import { measured, postJson } from "./support";

let h: Harness;
const NOW = Date.now();
const HOUR = 60 * 60 * 1000;

const rowsRead: Record<string, { read: number; written: number }> = {};

beforeAll(async () => {
  h = await startHarness();
});

afterAll(() => {
  console.log(`D1 rows per video call: ${JSON.stringify(rowsRead, null, 2)}`);
  return h?.close();
});

async function call<T>({
  label,
  path,
  init,
}: {
  label: string;
  path: string;
  init?: RequestInit;
}) {
  const result = await measured({ h, request: () => h.api(path, init) });
  rowsRead[label] = {
    read: result.counts.d1RowsRead,
    written: result.counts.d1RowsWritten,
  };
  return result as typeof result & { body?: T };
}

const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const youtubeItem = ({
  id,
  title = "درس في التوحيد",
  duration = "PT8M5S",
  live = "none",
  description = "",
}: {
  id: string;
  title?: string;
  duration?: string;
  live?: string;
  description?: string;
}) => ({
  id,
  snippet: {
    title,
    channelTitle: "قناة الدروس",
    description,
    publishedAt: "2025-03-01T10:00:00Z",
    liveBroadcastContent: live,
  },
  contentDetails: { duration },
});

// A finished video with `count` segments of three words each, 60 s apart.
async function seedVideo({
  id,
  youtubeId,
  count,
  workId = null,
}: {
  id: string;
  youtubeId: string;
  count: number;
  workId?: string | null;
}) {
  await h.sql([
    {
      sql: `INSERT INTO videos (id, youtube_id, url, title, channel, duration_ms, status,
                                segment_count, word_count, work_id, transcript_key, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'قناة', ?, 'done', ?, ?, ?, ?, ?, ?)`,
      params: [
        id,
        youtubeId,
        `https://www.youtube.com/watch?v=${youtubeId}`,
        `محاضرة ${id}`,
        count * 60_000,
        count,
        count * 3,
        workId,
        `videos/${id}/transcript.json`,
        NOW,
        NOW,
      ],
    },
    {
      sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${count - 1})
            INSERT INTO video_segments (id, video_id, idx, start_ms, end_ms, chapter_idx, speaker,
                                        text, word_times, uncertain, updated_at)
            SELECT ? || '-s' || i, ?, i, i * 60000, i * 60000 + 59000, NULL, 'speaker_0',
                   'قال الشيخ رحمه' , '[0,40,50,90,100,150]', CASE WHEN i % 2 = 0 THEN '[1]' END, ${NOW}
              FROM n`,
      params: [id, id],
    },
  ]);
}

describe("pages path with videos present", () => {
  type Snapshot = Record<string, { read: number; body: unknown }>;
  const PAGE_ROUTES = [
    "/api/books/pp1/status",
    "/api/books/pp1",
    "/api/reviews?limit=50",
    "/api/reviews?book=pp1&limit=20",
    "/api/reviews/summary?days=30",
    "/api/books/pp1/files/pp1-f1/reviews",
  ];
  const snapshot = async (): Promise<Snapshot> => {
    const out: Snapshot = {};
    for (const path of PAGE_ROUTES) {
      const { response, counts } = await measured({
        h,
        request: () => h.api(path),
      });
      expect(response.status, path).toBe(200);
      out[path] = {
        read: counts.d1RowsRead,
        // `since` is the window start, computed from the clock.
        body: {
          ...((await (await h.api(path)).json()) as object),
          since: null,
        },
      };
    }
    return out;
  };
  const jobsReview = async () => {
    const { counts } = await measured({ h, request: () => h.api("/api/jobs") });
    const body = (await (await h.api("/api/jobs")).json()) as {
      review: {
        waiting: unknown[];
        waiting_videos: unknown[];
        in_flight: Record<string, unknown>[];
        recent: Record<string, unknown>[];
      };
    };
    return { counts, review: body.review };
  };
  // A batch's own page fields; its totals also count its segments.
  const pageFields = ({
    segments: _segments,
    segments_reviewed: _reviewed,
    changed: _changed,
    words_added: _added,
    words_removed: _removed,
    cost_usd: _cost,
    ...rest
  }: Record<string, unknown>) => rest;

  beforeAll(async () => {
    await h.sql([
      {
        sql: `INSERT INTO books (id, title, created_at, review_enabled) VALUES
                ('pp1', 'Pages 1', 1, 1), ('pp2', 'Pages 2', 1, 1),
                ('pp3', 'Pages 3', 1, 1)`,
      },
      {
        sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 599)
              INSERT INTO files (file_id, book_id, r2_key, state, text_key, preview, created_at, updated_at)
              SELECT 'pp' || (i / 200 + 1) || '-f' || (i % 200), 'pp' || (i / 200 + 1), 'k', 'done',
                     't/' || i, 'p', 1, ${NOW} FROM n`,
      },
      {
        sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2)
              INSERT INTO review_batches (instance_id, batch_id, created_at, model, pages, stage,
                                          submitted_at, succeeded, ended_at)
              SELECT 'pp-review-' || i, 'pp_batch_' || i, ${NOW} - (3 - i) * ${HOUR}, 'claude-opus-5-5', 10,
                     'applying', ${NOW} - (3 - i) * ${HOUR}, 10, ${NOW} - (3 - i) * ${HOUR} + 60000 FROM n`,
      },
      {
        sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 29)
              INSERT INTO page_reviews (file_id, batch_id, book_id, created_at, model, effort, status,
                                        edits_proposed, edits_applied, edits_failed, edits,
                                        chars_changed, chars_total, input_tokens, output_tokens, cost_usd)
              SELECT 'pp1-f' || i, 'pp_batch_' || (i / 10), 'pp1', ${NOW} - (3 - i / 10) * ${HOUR} + 120000,
                     'claude-opus-5-5', 'low', CASE WHEN i % 3 = 0 THEN 'no_changes' ELSE 'applied' END,
                     0, 0, 0, '{"words_added":2,"words_removed":1}', 5, 900, 4000, 600, 0.02 FROM n`,
      },
      {
        sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 14)
              INSERT INTO review_queue (file_id, book_id, queued_at, attempts)
              SELECT 'pp1-f' || (100 + i), 'pp1', 1, i < 2 FROM n`,
      },
      {
        sql: `INSERT INTO spend_daily (day, book_id, kind, model, cost_usd, input_tokens, output_tokens, calls, pages)
              VALUES (date(${NOW} / 1000, 'unixepoch'), 'pp1', 'review', 'claude-opus-5-5', 0.6, 1, 1, 30, 30),
                     -- A neighbour in the (book_id, kind) index, so the range
                     -- scan's one-past-the-end row is there before and after.
                     (date(${NOW} / 1000, 'unixepoch'), 'pp2', 'ocr', 'inkling-2-small', 0.1, 1, 1, 1, 1)`,
      },
    ]);
  });

  it("reads the same rows and answers the same before and after videos are added", async () => {
    const reviewBefore = await measured({
      h,
      request: () => postJson({ h, path: "/api/books/pp3/review", body: {} }),
    });
    expect(reviewBefore.response.status).toBe(200);
    const before = await snapshot();
    const jobsBefore = await jobsReview();

    // Videos with segments queued, in the same review batches, reviewed,
    // edited, and transcription spend.
    await seedVideo({ id: "pv1", youtubeId: "pagesVid001", count: 300 });
    await h.sql([
      {
        sql: `INSERT INTO segment_review_queue (segment_id, video_id, queued_at, attempts)
              SELECT id, video_id, 1, idx < 5 FROM video_segments WHERE video_id = 'pv1' AND idx >= 100`,
      },
      {
        sql: "UPDATE review_batches SET segments = 50 WHERE batch_id IN ('pp_batch_0', 'pp_batch_1')",
      },
      {
        sql: `INSERT INTO segment_reviews (segment_id, batch_id, video_id, created_at, model, effort, status,
                                           words_added, words_removed, words_total, input_tokens,
                                           output_tokens, cost_usd)
              SELECT id, 'pp_batch_' || (idx / 50), 'pv1', ${NOW} - 2 * ${HOUR}, 'claude-opus-5-5', 'medium',
                     CASE WHEN idx % 2 = 0 THEN 'applied' ELSE 'no_changes' END, 1, 1, 3, 1000, 100, 0.01
                FROM video_segments WHERE video_id = 'pv1' AND idx < 100`,
      },
      {
        sql: `INSERT INTO segment_revisions (segment_id, video_id, change, prev_text, prev_times, created_at)
              SELECT id, video_id, 'review', text, word_times, ${NOW} FROM video_segments
               WHERE video_id = 'pv1' AND idx < 100 AND idx % 2 = 0`,
      },
      {
        sql: `INSERT INTO spend_daily (day, book_id, kind, model, cost_usd, input_tokens, output_tokens, calls, pages)
              VALUES (date(${NOW} / 1000, 'unixepoch'), 'pv1', 'transcribe', 'scribe_v2', 1.6, 0, 0, 1, 0)`,
      },
    ]);

    const after = await snapshot();
    for (const path of PAGE_ROUTES) {
      expect(after[path]?.read, path).toBe(before[path]?.read);
      expect(after[path]?.body, path).toEqual(before[path]?.body);
    }

    // Jobs: the page parts are unchanged; segments show beside them.
    const jobsAfter = await jobsReview();
    expect(jobsAfter.review.waiting).toEqual(jobsBefore.review.waiting);
    expect(jobsAfter.review.recent.map(pageFields)).toEqual(
      jobsBefore.review.recent.map(pageFields),
    );
    const newest = jobsAfter.review.recent.find(
      (b) => b.instance_id === "pp-review-2",
    );
    const newestBefore = jobsBefore.review.recent.find(
      (b) => b.instance_id === "pp-review-2",
    );
    // Segments 0-99 were reviewed in batches 0 and 1; batch 2 had none.
    expect(newest).toMatchObject({ segments: 0, segments_reviewed: 0 });
    const batch0 = jobsAfter.review.recent.find(
      (b) => b.instance_id === "pp-review-0",
    );
    const batch0Before = jobsBefore.review.recent.find(
      (b) => b.instance_id === "pp-review-0",
    );
    expect(batch0).toMatchObject({
      segments: 50,
      segments_reviewed: 50,
      changed: (batch0Before?.changed as number) + 25,
      words_added: (batch0Before?.words_added as number) + 25,
    });
    expect(batch0?.cost_usd).toBeCloseTo(
      (batch0Before?.cost_usd as number) + 0.5,
      9,
    );
    expect(newest?.changed).toBe(newestBefore?.changed);
    expect(jobsAfter.review.waiting_videos).toEqual([
      { video_id: "pv1", title: "محاضرة pv1", segments: 200, retrying: 0 },
    ]);
    // Only the segment reads are added, in proportion to the 200 waiting
    // segments (queue index, row, and the pass of the subquery that caps the
    // count at the oldest 1,000) and the 100 segment reviews of the listed
    // batches (window index + row).
    rowsRead["GET /api/jobs (pages only)"] = {
      read: jobsBefore.counts.d1RowsRead,
      written: 0,
    };
    rowsRead["GET /api/jobs (+200 waiting segments, 100 reviewed)"] = {
      read: jobsAfter.counts.d1RowsRead,
      written: 0,
    };
    expect(jobsAfter.counts.d1RowsRead).toBeLessThanOrEqual(
      jobsBefore.counts.d1RowsRead + 3 * 200 + 2 * 100,
    );

    // The same review click as before, from the same page state.
    await h.sql([{ sql: "DELETE FROM review_queue WHERE book_id = 'pp3'" }]);
    const reviewAfter = await measured({
      h,
      request: () => postJson({ h, path: "/api/books/pp3/review", body: {} }),
    });
    expect(reviewAfter.counts.d1RowsRead).toBe(reviewBefore.counts.d1RowsRead);
    expect(reviewAfter.counts.d1RowsWritten).toBe(
      reviewBefore.counts.d1RowsWritten,
    );
  });
});

describe("POST /api/videos", () => {
  beforeAll(() => {
    h.youtube.videos.set(
      "ti0Ovt6M0-k",
      youtubeItem({
        id: "ti0Ovt6M0-k",
        description:
          "0:00 المقدمة\n2:10 الباب الأول\n5:30 الخاتمة\nرابط القناة",
      }),
    );
    h.youtube.videos.set(
      "liveStream1",
      youtubeItem({ id: "liveStream1", duration: "P0D", live: "live" }),
    );
    h.youtube.videos.set(
      "longLecture",
      youtubeItem({ id: "longLecture", duration: "PT4H0M1S" }),
    );
  });

  it("adds a video from its link and starts the ingest", async () => {
    h.youtube.calls.length = 0;
    const { response, counts, operations } = await call({
      label: "POST /api/videos",
      path: "/api/videos",
      init: json({ url: "https://youtu.be/ti0Ovt6M0-k?si=share" }),
    });
    expect(response.status).toBe(201);
    const [row] = await h.query<{
      id: string;
      title: string;
      status: string;
      duration_ms: number;
      chapters: string;
      review_enabled: number;
    }>(
      "SELECT id, title, status, duration_ms, chapters, review_enabled FROM videos WHERE youtube_id = 'ti0Ovt6M0-k'",
    );
    expect(row).toMatchObject({
      title: "درس في التوحيد",
      status: "transcribing",
      duration_ms: 485_000,
      review_enabled: 1,
    });
    expect(JSON.parse(row?.chapters ?? "null")).toEqual([
      { start_ms: 0, title: "المقدمة" },
      { start_ms: 130_000, title: "الباب الأول" },
      { start_ms: 330_000, title: "الخاتمة" },
    ]);
    expect(h.youtube.calls).toEqual([
      "GET /youtube/videos?part=snippet%2CcontentDetails&id=ti0Ovt6M0-k&key=contract-youtube-key",
    ]);
    const creates = operations.filter((o) => o.kind === "workflow.create");
    expect(creates.map((o) => o.detail)).toEqual([
      expect.stringMatching(new RegExp(`^video-${row?.id}-\\d+$`)),
    ]);
    expect(counts.d1RoundTrips).toBe(2);
    // The row and its two indexes.
    expect(counts.d1RowsWritten).toBeLessThanOrEqual(4);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(2);
  });

  it("answers with the video's fields only", async () => {
    h.youtube.videos.set("shapeVideo1", youtubeItem({ id: "shapeVideo1" }));
    const response = await postJson({
      h,
      path: "/api/videos",
      body: { url: "shapeVideo1" },
    });
    const { video } = (await response.json()) as {
      video: Record<string, unknown>;
    };
    expect(Object.keys(video).sort()).toEqual(
      [
        "id",
        "youtube_id",
        "url",
        "title",
        "channel",
        "duration_ms",
        "published_at",
        "status",
        "error",
        "work_id",
        "segment_count",
        "word_count",
        "review_enabled",
        "transcribe_cost_usd",
        "review_cost_usd",
        "created_at",
        "updated_at",
      ].sort(),
    );
  });

  it("answers 409 with the existing video for a link already added", async () => {
    const [existing] = await h.query<{ id: string }>(
      "SELECT id FROM videos WHERE youtube_id = 'ti0Ovt6M0-k'",
    );
    h.youtube.calls.length = 0;
    const { response, counts } = await call({
      label: "POST /api/videos (409)",
      path: "/api/videos",
      init: json({ url: "https://www.youtube.com/watch?v=ti0Ovt6M0-k" }),
    });
    expect(response.status).toBe(409);
    expect(counts).toMatchObject({ d1RoundTrips: 1, workflowCreates: 0 });
    expect(h.youtube.calls).toEqual([]);
    const again = await postJson({
      h,
      path: "/api/videos",
      body: { url: "ti0Ovt6M0-k" },
    });
    expect(await again.json()).toEqual({
      success: false,
      error: "This video was already added",
      video_id: existing?.id,
    });
  });

  it("refuses links that aren't YouTube videos, live streams, and lectures over 4 hours", async () => {
    for (const [url, error] of [
      ["https://vimeo.com/123", "Not a YouTube video link"],
      [
        "https://www.youtube.com/live/liveStream1",
        "Live streams and upcoming videos can't be transcribed; add it once it has been published",
      ],
      ["https://youtu.be/longLecture", "Videos over 4 hours aren't accepted"],
    ] as const) {
      const response = await postJson({
        h,
        path: "/api/videos",
        body: { url },
      });
      expect(response.status, url).toBe(422);
      expect(await response.json(), url).toMatchObject({ error });
    }
  });

  it("answers 404 for a video YouTube doesn't have, or a missing work", async () => {
    const missing = await postJson({
      h,
      path: "/api/videos",
      body: { url: "https://youtu.be/notThere000" },
    });
    expect(missing.status).toBe(404);
    const noWork = await postJson({
      h,
      path: "/api/videos",
      body: { url: "https://youtu.be/notThere000", work_id: "no-such-work" },
    });
    expect(noWork.status).toBe(404);
    expect(await noWork.json()).toMatchObject({
      error: "Work 'no-such-work' not found",
    });
  });
});

describe("reading a video", () => {
  beforeAll(async () => {
    await seedVideo({ id: "rv1", youtubeId: "readVideo01", count: 240 });
    await h.sql([
      {
        sql: `INSERT INTO segment_review_queue (segment_id, video_id, queued_at, attempts, instance_id)
              VALUES ('rv1-s0', 'rv1', 1, 0, NULL), ('rv1-s1', 'rv1', 1, 0, 'review-x')`,
      },
    ]);
  });

  it("lists videos newest first", async () => {
    const { response, counts } = await call({
      label: "GET /api/videos",
      path: "/api/videos",
    });
    expect(response.status).toBe(200);
    const { videos } = (await (await h.api("/api/videos")).json()) as {
      videos: { id: string; review_enabled: boolean }[];
    };
    expect(videos.map((v) => v.id)).toContain("rv1");
    expect(videos[0]?.review_enabled).toBe(true);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(2 * videos.length);
  });

  it("returns a 4-hour lecture's whole transcript in one call, reading only its rows", async () => {
    const { response, counts } = await call({
      label: "GET /api/videos/:id (240 segments)",
      path: "/api/videos/rv1",
    });
    expect(response.status).toBe(200);
    const body = (await (await h.api("/api/videos/rv1")).json()) as {
      video: { id: string; chapters: unknown };
      segments: { id: string; idx: number; text: string }[];
      review_queue: { segment_id: string; in_review: boolean }[];
    };
    expect(body.video).toMatchObject({ id: "rv1", chapters: null });
    expect(body.segments).toHaveLength(240);
    expect(body.segments[3]).toMatchObject({ id: "rv1-s3", idx: 3 });
    expect(body.segments[0]).not.toHaveProperty("word_times");
    expect(body.review_queue).toEqual([
      { segment_id: "rv1-s0", in_review: false },
      { segment_id: "rv1-s1", in_review: true },
    ]);
    expect(counts.d1RoundTrips).toBe(1);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(1 + 240 + 2);
  });

  it("pages segments with absolute word timings", async () => {
    const { response, counts } = await call({
      label: "GET /api/videos/:id/segments?from=100&limit=100",
      path: "/api/videos/rv1/segments?from=100&limit=100",
    });
    expect(response.status).toBe(200);
    const body = (await (
      await h.api("/api/videos/rv1/segments?from=100&limit=100")
    ).json()) as {
      segments: { idx: number; word_times: number[]; uncertain: number[] }[];
      next_from: number | null;
    };
    expect(body.segments).toHaveLength(100);
    expect(body.segments[0]).toMatchObject({
      idx: 100,
      word_times: [
        6_000_000, 6_000_400, 6_000_500, 6_000_900, 6_001_000, 6_001_500,
      ],
      uncertain: [1],
    });
    expect(body.next_from).toBe(200);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(102);

    const last = (await (
      await h.api("/api/videos/rv1/segments?from=200&limit=100")
    ).json()) as { segments: unknown[]; next_from: number | null };
    expect(last.segments).toHaveLength(40);
    expect(last.next_from).toBeNull();
    expect((await h.api("/api/videos/rv1/segments?limit=101")).status).toBe(
      400,
    );
  });

  it("answers 404 for a missing video or segment", async () => {
    expect((await h.api("/api/videos/nope")).status).toBe(404);
    expect((await h.api("/api/videos/nope/segments")).status).toBe(404);
    expect((await h.api("/api/videos/rv1/segments/nope")).status).toBe(404);
    expect((await h.api("/api/videos/nope/segments/rv1-s0")).status).toBe(404);
  });
});

describe("editing a segment", () => {
  beforeAll(async () => {
    await seedVideo({ id: "ev1", youtubeId: "editVideo01", count: 3 });
  });

  it("realigns word timings, keeps a revision and reindexes the segment", async () => {
    h.meili.calls.length = 0;
    const { response, counts } = await call({
      label: "PATCH .../segments/:id/text",
      path: "/api/videos/ev1/segments/ev1-s1/text",
      init: json(
        {
          edits: [{ old: "رحمه", new: "رحمه الله" }],
          note: "added a word",
        },
        "PATCH",
      ),
    });
    expect(response.status).toBe(200);
    const [segment] = await h.query<{
      text: string;
      word_times: string;
      text_edited_at: number | null;
    }>(
      "SELECT text, word_times, text_edited_at FROM video_segments WHERE id = 'ev1-s1'",
    );
    expect(segment?.text).toBe("قال الشيخ رحمه الله");
    // Unchanged words keep their timings; the inserted one is interpolated
    // after the last word.
    const times = JSON.parse(segment?.word_times ?? "[]") as number[];
    expect(times.slice(0, 6)).toEqual([0, 40, 50, 90, 100, 150]);
    expect(times).toHaveLength(8);
    expect(segment?.text.split(/\s+/)).toHaveLength(times.length / 2);
    expect(segment?.text_edited_at).not.toBeNull();
    expect(counts).toMatchObject({ d1RowsWritten: expect.any(Number) });
    expect(counts.d1RowsRead).toBeLessThanOrEqual(10);
    expect(h.meili.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /indexes/segments/documents",
    ]);
    expect(h.meili.calls[0]?.body).toEqual([
      {
        id: "ev1-s1_0",
        segment_id: "ev1-s1",
        segment_idx: 1,
        video_id: "ev1",
        youtube_id: "editVideo01",
        start_ms: 60_000,
        video_title: "محاضرة ev1",
        work_id: null,
        work_name: null,
        author: null,
        tags: [],
        text: "قال الشيخ رحمه الله",
        segment_text: "قال الشيخ رحمه الله",
      },
    ]);

    const history = (await (
      await h.api("/api/videos/ev1/segments/ev1-s1/history")
    ).json()) as { revisions: { id: number; change: string; note: string }[] };
    expect(history.revisions).toEqual([
      expect.objectContaining({ change: "edit", note: "added a word" }),
    ]);
    const old = (await (
      await h.api(
        `/api/videos/ev1/segments/ev1-s1?rev=${history.revisions[0]?.id}`,
      )
    ).json()) as { segment: { text: string; word_times: number[] } };
    expect(old.segment.text).toBe("قال الشيخ رحمه");
    expect(old.segment.word_times).toEqual([
      60_000, 60_400, 60_500, 60_900, 61_000, 61_500,
    ]);
  });

  it("restores a revision's text and reports an unchanged edit", async () => {
    const restored = await h.api("/api/videos/ev1/segments/ev1-s1/text", {
      ...json({ text: "قال الشيخ رحمه" }, "PATCH"),
    });
    expect(await restored.json()).toMatchObject({ changed: true });
    const same = await h.api("/api/videos/ev1/segments/ev1-s1/text", {
      ...json({ text: "قال  الشيخ رحمه " }, "PATCH"),
    });
    expect(await same.json()).toMatchObject({
      changed: false,
      revision_id: null,
    });
  });

  it("refuses an edit that doesn't apply, an empty text, or both forms", async () => {
    const path = "/api/videos/ev1/segments/ev1-s2/text";
    const notFound = await h.api(
      path,
      json({ edits: [{ old: "غير موجود", new: "x" }] }, "PATCH"),
    );
    expect(notFound.status).toBe(422);
    expect(await notFound.json()).toMatchObject({ failed_edit: 0 });
    expect((await h.api(path, json({ text: "   " }, "PATCH"))).status).toBe(
      422,
    );
    expect(
      (
        await h.api(
          path,
          json({ text: "a", edits: [{ old: "قال", new: "b" }] }, "PATCH"),
        )
      ).status,
    ).toBe(400);
  });
});

describe("updating, reviewing, retrying and deleting a video", () => {
  beforeAll(async () => {
    await seedVideo({ id: "uv1", youtubeId: "updVideo001", count: 6 });
    await h.sql([
      {
        sql: `INSERT INTO works (id, name, author, created_at) VALUES ('uv-work', 'كتاب التوحيد', 'المؤلف', 1)`,
      },
      {
        sql: "UPDATE video_segments SET text_edited_at = 1 WHERE id = 'uv1-s5'",
      },
      {
        sql: "UPDATE video_segments SET reviewed_at = 1, review_status = 'applied' WHERE id = 'uv1-s4'",
      },
    ]);
  });

  it("renames, links to a work and patches the segment chunks", async () => {
    h.meili.calls.length = 0;
    h.meili.segmentDocIds = ["uv1-s0_0"];
    const { response, counts } = await call({
      label: "PATCH /api/videos/:id",
      path: "/api/videos/uv1",
      init: json({ title: "شرح كتاب التوحيد", work_id: "uv-work" }, "PATCH"),
    });
    expect(response.status).toBe(200);
    expect(await (await h.api("/api/videos/uv1")).json()).toMatchObject({
      video: { title: "شرح كتاب التوحيد", work_id: "uv-work" },
    });
    h.meili.segmentDocIds = [];
    // The chunks are found by video_id, then patched.
    expect(h.meili.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      [
        "POST",
        "/indexes/segments/documents/fetch",
        expect.objectContaining({ filter: 'video_id = "uv1"' }),
      ],
      [
        "PUT",
        "/indexes/segments/documents?skipCreation=true",
        [
          {
            id: "uv1-s0_0",
            video_title: "شرح كتاب التوحيد",
            work_id: "uv-work",
            work_name: "كتاب التوحيد",
            author: "المؤلف",
            tags: [],
          },
        ],
      ],
    ]);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(6);
    const listed = (await (await h.api("/api/videos?work=uv-work")).json()) as {
      videos: { id: string }[];
    };
    expect(listed.videos.map((v) => v.id)).toEqual(["uv1"]);
  });

  it("queues the never-reviewed segments, skipping hand-edited ones", async () => {
    const { response, counts } = await call({
      label: "POST /api/videos/:id/review",
      path: "/api/videos/uv1/review",
      init: json({}),
    });
    expect(response.status).toBe(200);
    expect(
      await (
        await postJson({ h, path: "/api/videos/uv1/review", body: {} })
      ).json(),
    ).toEqual({
      success: true,
      queued: 0,
      skipped_hand_edited: 1,
      already_queued: 4,
    });
    const queued = await h.query<{ segment_id: string; requested: number }>(
      "SELECT segment_id, requested FROM segment_review_queue WHERE video_id = 'uv1' ORDER BY segment_id",
    );
    expect(queued).toEqual(
      ["uv1-s0", "uv1-s1", "uv1-s2", "uv1-s3"].map((segment_id) => ({
        segment_id,
        requested: 0,
      })),
    );
    expect(counts.d1RowsWritten).toBeGreaterThan(0);

    const all = await postJson({
      h,
      path: "/api/videos/uv1/review",
      body: { all: true },
    });
    expect(await all.json()).toMatchObject({ queued: 1 });
  });

  it("refuses a plain review with review off, but takes a one-off", async () => {
    await h.api("/api/videos/uv1", json({ review_enabled: false }, "PATCH"));
    const off = await postJson({ h, path: "/api/videos/uv1/review", body: {} });
    expect(off.status).toBe(409);
    const oneOff = await postJson({
      h,
      path: "/api/videos/uv1/review",
      body: { segment_ids: ["uv1-s0"] },
    });
    expect(oneOff.status).toBe(200);
  });

  it("retries only a failed video", async () => {
    const notFailed = await h.api("/api/videos/uv1/retry", { method: "POST" });
    expect(notFailed.status).toBe(409);
    await h.sql([
      {
        sql: "UPDATE videos SET status = 'failed', error = 'boom' WHERE id = 'uv1'",
      },
    ]);
    const { response, counts } = await call({
      label: "POST /api/videos/:id/retry",
      path: "/api/videos/uv1/retry",
      init: { method: "POST" },
    });
    expect(response.status).toBe(202);
    expect(counts.workflowCreates).toBe(1);
    const [row] = await h.query<{ status: string; error: string | null }>(
      "SELECT status, error FROM videos WHERE id = 'uv1'",
    );
    // Its transcript is stored, so the ingest resumes past transcription.
    expect(row).toEqual({ status: "processing", error: null });
  });

  it("deletes the video, its segments, history and search chunks, keeping spend", async () => {
    await h.sql([
      {
        sql: `INSERT INTO segment_revisions (segment_id, video_id, change, prev_text, prev_times, created_at)
              VALUES ('uv1-s0', 'uv1', 'edit', 'x', '[0,1]', 1)`,
      },
      {
        sql: `INSERT INTO spend_daily (day, book_id, kind, model, cost_usd, input_tokens, output_tokens, calls, pages)
              VALUES ('2026-01-01', 'uv1', 'transcribe', 'scribe_v2', 0.03, 0, 0, 1, 0)`,
      },
    ]);
    await h.putObject({
      key: "videos/uv1/transcript.json",
      body: '{"words":[]}',
    });
    h.meili.calls.length = 0;
    const { response, counts } = await call({
      label: "DELETE /api/videos/:id",
      path: "/api/videos/uv1",
      init: { method: "DELETE" },
    });
    expect(response.status).toBe(200);
    expect(counts.r2Writes).toBe(1);
    expect(await h.listObjects("videos/uv1/")).toEqual([]);
    for (const table of [
      "video_segments",
      "segment_revisions",
      "segment_review_queue",
    ]) {
      expect(
        await h.query(`SELECT 1 FROM ${table} WHERE video_id = 'uv1'`),
        table,
      ).toEqual([]);
    }
    expect(
      await h.query("SELECT 1 FROM spend_daily WHERE book_id = 'uv1'"),
    ).toHaveLength(1);
    expect(h.meili.calls).toEqual([
      expect.objectContaining({
        path: "/indexes/segments/documents/delete",
        body: { filter: 'video_id = "uv1"' },
      }),
    ]);
    expect((await h.api("/api/videos/uv1")).status).toBe(404);
  });
});

describe("works and spend with videos", () => {
  it("unlinks a deleted work's videos, even when its copies are deleted", async () => {
    await h.sql([
      {
        sql: "INSERT INTO works (id, name, created_at) VALUES ('wv-work', 'عمل', 1)",
      },
    ]);
    await seedVideo({
      id: "wv1",
      youtubeId: "workVideo01",
      count: 1,
      workId: "wv-work",
    });
    h.meili.calls.length = 0;
    h.meili.segmentDocIds = ["wv1-s0_0"];
    const response = await h.api("/api/works/wv-work?copies=delete", {
      method: "DELETE",
    });
    expect(response.status).toBe(200);
    const [video] = await h.query<{ work_id: string | null }>(
      "SELECT work_id FROM videos WHERE id = 'wv1'",
    );
    expect(video?.work_id).toBeNull();
    h.meili.segmentDocIds = [];
    // The video's segment chunks lose the work's fields; the books index is
    // searched too (no copies here).
    expect(h.meili.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      [
        "POST",
        "/indexes/books/documents/fetch",
        expect.objectContaining({ filter: 'work_id = "wv-work"' }),
      ],
      [
        "POST",
        "/indexes/segments/documents/fetch",
        expect.objectContaining({ filter: 'work_id = "wv-work"' }),
      ],
      [
        "PUT",
        "/indexes/segments/documents?skipCreation=true",
        [
          {
            id: "wv1-s0_0",
            work_id: null,
            work_name: null,
            author: null,
            tags: [],
          },
        ],
      ],
    ]);
  });

  it("totals transcription spend and names videos among the top spenders", async () => {
    const body = (await (await h.api("/api/spend?days=7")).json()) as {
      daily: { transcribe_cost_usd: number }[];
      top_books: { kind: string; book_id: string; type: string }[];
    };
    expect(body.daily.at(-1)?.transcribe_cost_usd).toBeCloseTo(1.6, 9);
    expect(body.top_books).toContainEqual(
      expect.objectContaining({
        kind: "transcribe",
        book_id: "pv1",
        type: "video",
      }),
    );
  });

  it("walks videos after books in a full search rebuild", async () => {
    const { messages } = await measured({
      h,
      request: () => h.api("/api/search/reindex", { method: "POST" }),
    });
    const [message] = messages as {
      kind: string;
      bookIds: string[];
      videoIds?: string[];
    }[];
    expect(message?.videoIds).toEqual(
      expect.arrayContaining(["pv1", "rv1", "ev1", "wv1"]),
    );
  });
});

describe("GET /api/jobs with a large review backlog", () => {
  it("reads a bounded number of rows however many segments wait", async () => {
    const jobs = async () => {
      const result = await measured({ h, request: () => h.api("/api/jobs") });
      const body = (await (await h.api("/api/jobs")).json()) as {
        review: {
          waiting_videos: { segments: number }[];
          waiting_capped: boolean;
        };
      };
      return { read: result.counts.d1RowsRead, review: body.review };
    };
    const before = await jobs();

    // 3,000 segments waiting and 3,000 claimed by a running batch.
    await seedVideo({ id: "bigv", youtubeId: "bigBacklog01", count: 6_000 });
    await h.sql([
      {
        sql: `INSERT INTO segment_review_queue (segment_id, video_id, queued_at, attempts, instance_id)
              SELECT id, video_id, idx, 0, CASE WHEN idx % 2 = 0 THEN 'big-instance' END
                FROM video_segments WHERE video_id = 'bigv'`,
      },
    ]);
    const after = await jobs();
    rowsRead["GET /api/jobs (+3,000 waiting and 3,000 claimed segments)"] = {
      read: after.read,
      written: 0,
    };
    expect(after.review.waiting_capped).toBe(true);
    const counted = after.review.waiting_videos.reduce(
      (n, v) => n + v.segments,
      0,
    );
    expect(counted).toBe(1_000);
    // At most the oldest 1,000 waiting rows (index entry, row, and the
    // counting subquery's pass) and their videos: the claimed rows and the
    // rest of the backlog aren't read. Before the cap and the instance
    // index, this call read 7,036 rows here; now 2,836.
    expect(after.read - before.read).toBeLessThanOrEqual(3 * 1_000 + 10);
  });
});
