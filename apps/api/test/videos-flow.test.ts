// A lecture video from transcript to reviewed segments, on fakes: the ingest
// steps the Workflow runs, then a review batch holding segments, then the
// apply of each segment's result. Checks the word-timing invariant at every
// point the text can change.

import { Effect, Logger } from "effect";
import { describe, expect, it } from "vitest";
import { NetworkError } from "../src/effect/errors";
import type { AppServices } from "../src/effect/services";
import { REVIEW_MODEL } from "../src/lib/cost";
import { applySegmentReview } from "../src/review/applySegment";
import { type ReviewApplyMessage, reviewCustomId } from "../src/review/message";
import {
  APPLY_CHUNK,
  applyChunk,
  applyChunks,
  claimItems,
  planApplies,
  prepareSegmentPart,
  recordUnapplied,
  releaseClaims,
  storeResults,
  submitBatch,
} from "../src/review/steps";
import { splitWords } from "../src/videos/align";
import {
  finishVideo,
  indexSegmentsFrom,
  type SegmentedSlice,
  segmentSlice,
  transcribeVideo,
  videoKeys,
} from "../src/videos/ingest";
import type { SegmenterState } from "../src/videos/segment";
import { makeWorld, type TestWorld } from "./support/fakes";
import { syntheticResponse, syntheticWords } from "./support/transcript";

const run = <A, E>(
  world: TestWorld,
  program: Effect.Effect<A, E, AppServices>,
) =>
  Effect.runPromise(
    program.pipe(Effect.provide(world.layer), Effect.provide(Logger.layer([]))),
  );

const VIDEO_ID = "video-1";
const YOUTUBE_ID = "ti0Ovt6M0-k";
const INSTANCE = "review-1";

function seedVideo({
  world,
  chapters = null,
  reviewEnabled = true,
}: {
  world: TestWorld;
  chapters?: { start_ms: number; title: string }[] | null;
  reviewEnabled?: boolean;
}) {
  world.sqlite
    .prepare(
      `INSERT INTO videos (id, youtube_id, url, title, duration_ms, chapters, status,
                           review_enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'درس', 0, ?, 'transcribing', ?, 1, 1)`,
    )
    .run(
      VIDEO_ID,
      YOUTUBE_ID,
      `https://www.youtube.com/watch?v=${YOUTUBE_ID}`,
      chapters ? JSON.stringify(chapters) : null,
      reviewEnabled ? 1 : 0,
    );
}

interface SegmentRow {
  id: string;
  idx: number;
  start_ms: number;
  end_ms: number;
  chapter_idx: number | null;
  text: string;
  word_times: string;
  uncertain: string | null;
  review_status: string | null;
  reviewed_at: number | null;
  review_words_added: number | null;
  review_words_removed: number | null;
}

const segments = (world: TestWorld) =>
  world.sqlite
    .prepare(
      "SELECT id, idx, start_ms, end_ms, chapter_idx, text, word_times, uncertain, review_status, reviewed_at, review_words_added, review_words_removed FROM video_segments ORDER BY idx",
    )
    .all() as unknown as SegmentRow[];

function expectAligned(rows: readonly SegmentRow[]) {
  for (const row of rows) {
    const times = JSON.parse(row.word_times) as number[];
    expect(times.length, row.id).toBe(2 * splitWords(row.text).length);
    for (let i = 1; i < times.length; i++) {
      expect(times[i], `${row.id} pair ${i}`).toBeGreaterThanOrEqual(
        times[i - 1] ?? 0,
      );
    }
  }
}

// Runs the ingest the way the Workflow does, step by step.
async function ingest(world: TestWorld) {
  const transcribed = await run(world, transcribeVideo(VIDEO_ID));
  if (!transcribed) throw new Error("video gone");
  let offset = transcribed.wordsOffset;
  let state: SegmenterState | null = null;
  let total = { segments: 0, words: 0, steps: 0 };
  for (;;) {
    const slice: SegmentedSlice = await run(
      world,
      segmentSlice({
        videoId: VIDEO_ID,
        offset,
        totalBytes: transcribed.totalBytes,
        state,
        chapterStartsMs: transcribed.chapterStartsMs,
      }),
    );
    total = {
      segments: total.segments + slice.segments,
      words: total.words + slice.words,
      steps: total.steps + 1,
    };
    offset = slice.offset;
    state = slice.state;
    if (slice.done) break;
  }
  let fromIdx: number | null = 0;
  while (fromIdx !== null) {
    fromIdx = await run(
      world,
      indexSegmentsFrom({ videoId: VIDEO_ID, fromIdx }),
    );
  }
  await run(
    world,
    finishVideo({
      videoId: VIDEO_ID,
      segments: total.segments,
      words: total.words,
    }),
  );
  return total;
}

function scriptTranscript(world: TestWorld, words: number) {
  world.videoSources.transcripts.push({
    bytes: new TextEncoder().encode(
      syntheticResponse(syntheticWords({ words, sentenceWords: 14 })),
    ),
  });
}

describe("video ingest", () => {
  it("transcribes once, segments in slices, indexes and queues the review", async () => {
    const world = makeWorld();
    seedVideo({
      world,
      chapters: [
        { start_ms: 0, title: "المقدمة" },
        { start_ms: 300_000, title: "الباب الأول" },
        { start_ms: 600_000, title: "الخاتمة" },
      ],
    });
    // 2,000 words at 0.4 s: about 13 minutes, several slices.
    scriptTranscript(world, 2000);

    const total = await ingest(world);

    expect(world.videoSources.transcribed).toEqual([
      `https://www.youtube.com/watch?v=${YOUTUBE_ID}`,
    ]);
    expect(world.bucket.keys("videos/")).toEqual([
      videoKeys(VIDEO_ID).transcript,
    ]);
    expect(total.steps).toBeGreaterThan(1);
    expect(total.words).toBe(2000);

    const rows = segments(world);
    expect(rows).toHaveLength(total.segments);
    expect(rows.map((r) => r.idx)).toEqual(rows.map((_, i) => i));
    expectAligned(rows);
    // Every word lands in exactly one segment, in order.
    expect(rows.reduce((n, r) => n + splitWords(r.text).length, 0)).toBe(2000);
    for (const row of rows) {
      expect(row.end_ms - row.start_ms, row.id).toBeLessThanOrEqual(150_000);
    }
    // A new chapter starts a new segment, at its first word.
    const chapterStarts = [0, 300_000, 600_000];
    expect([...new Set(rows.map((r) => r.chapter_idx))]).toEqual([0, 1, 2]);
    for (const [i, row] of rows.entries()) {
      const chapterStart = chapterStarts[row.chapter_idx ?? 0] ?? 0;
      expect(row.start_ms, row.id).toBeGreaterThanOrEqual(chapterStart);
      const previous = rows[i - 1];
      if (previous && previous.chapter_idx !== row.chapter_idx) {
        expect(previous.start_ms, row.id).toBeLessThan(chapterStart);
        expect(previous.end_ms, row.id).toBeLessThanOrEqual(row.start_ms);
      }
    }

    const video = world.sqlite
      .prepare(
        "SELECT status, segment_count, word_count, transcript_key, transcription_id, transcribe_cost_usd FROM videos",
      )
      .get();
    expect(video).toMatchObject({
      status: "done",
      segment_count: rows.length,
      word_count: 2000,
      transcript_key: videoKeys(VIDEO_ID).transcript,
      transcription_id: "synthetic-transcription",
    });
    expect(
      world.sqlite
        .prepare("SELECT kind, book_id, model, calls FROM spend_daily")
        .all(),
    ).toEqual([
      { kind: "transcribe", book_id: VIDEO_ID, model: "scribe_v2", calls: 1 },
    ]);

    const docs = [...world.segmentSearch.docs.values()];
    expect(new Set(docs.map((d) => d.segment_id))).toEqual(
      new Set(rows.map((r) => r.id)),
    );
    expect(docs[0]).toMatchObject({
      video_id: VIDEO_ID,
      youtube_id: YOUTUBE_ID,
      video_title: "درس",
    });
    expect(
      world.sqlite
        .prepare("SELECT COUNT(*) AS n FROM segment_review_queue")
        .get(),
    ).toEqual({ n: rows.length });
  });

  it("re-running every step changes nothing: same ids, no second charge", async () => {
    const world = makeWorld();
    seedVideo({ world });
    scriptTranscript(world, 600);
    await ingest(world);
    const first = segments(world);

    // A retried Workflow (or POST .../retry) reuses the stored transcript.
    await ingest(world);
    expect(world.videoSources.transcribed).toHaveLength(1);
    expect(segments(world)).toEqual(first);
    expect(
      world.sqlite.prepare("SELECT COUNT(*) AS n FROM spend_daily").get(),
    ).toEqual({ n: 1 });
  });

  it("queues nothing for review when the video has review off", async () => {
    const world = makeWorld();
    seedVideo({ world, reviewEnabled: false });
    scriptTranscript(world, 300);
    await ingest(world);
    expect(
      world.sqlite
        .prepare("SELECT COUNT(*) AS n FROM segment_review_queue")
        .get(),
    ).toEqual({ n: 0 });
  });

  it("writes no segments for a video deleted mid-ingest", async () => {
    const world = makeWorld();
    seedVideo({ world });
    scriptTranscript(world, 300);
    const transcribed = await run(world, transcribeVideo(VIDEO_ID));
    world.sqlite.exec(`DELETE FROM videos WHERE id = '${VIDEO_ID}'`);
    await run(
      world,
      segmentSlice({
        videoId: VIDEO_ID,
        offset: transcribed?.wordsOffset ?? 0,
        totalBytes: transcribed?.totalBytes ?? 0,
        state: null,
        chapterStartsMs: [],
      }),
    );
    expect(segments(world)).toEqual([]);
    expect(await run(world, transcribeVideo(VIDEO_ID))).toBeNull();
  });

  it("leaves no transcript and no charge when ElevenLabs fails", async () => {
    const world = makeWorld();
    seedVideo({ world });
    world.videoSources.transcripts.push({
      error: new NetworkError({ provider: "elevenlabs", detail: "reset" }),
    });
    await expect(run(world, transcribeVideo(VIDEO_ID))).rejects.toThrow();
    expect(world.bucket.keys("videos/")).toEqual([]);
    expect(
      world.sqlite.prepare("SELECT COUNT(*) AS n FROM spend_daily").get(),
    ).toEqual({ n: 0 });
  });
});

// ---- review -------------------------------------------------------------------

const USAGE = {
  input_tokens: 1200,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 900,
  output_tokens: 300,
};

const succeeded = ({
  segmentId,
  text,
  stopReason = "end_turn",
}: {
  segmentId: string;
  text: string;
  stopReason?: string;
}) =>
  JSON.stringify({
    custom_id: reviewCustomId({ instanceId: INSTANCE, fileId: segmentId }),
    result: {
      type: "succeeded",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: REVIEW_MODEL,
        content: [{ type: "text", text }],
        stop_reason: stopReason,
        usage: USAGE,
      },
    },
  });

// An ingested 600-word video whose segments all go through one batch, with
// `answer` giving each segment's result line.
async function reviewSegments({
  answer,
}: {
  answer: (segment: SegmentRow) => string;
}): Promise<{ world: TestWorld; messages: ReviewApplyMessage[] }> {
  const world = makeWorld();
  seedVideo({ world });
  scriptTranscript(world, 600);
  await ingest(world);
  const claimed = await run(world, claimItems(INSTANCE));
  expect(claimed.fileIds).toEqual([]);
  const prepared = await run(
    world,
    prepareSegmentPart({
      instanceId: INSTANCE,
      index: 0,
      segmentIds: claimed.segmentIds,
    }),
  );
  expect(prepared.segments).toBe(claimed.segmentIds.length);
  const { batchId } = await run(
    world,
    submitBatch({
      instanceId: INSTANCE,
      parts: 1,
      pages: 0,
      segments: claimed.segmentIds.length,
    }),
  );
  world.batches.results = new TextEncoder().encode(
    segments(world).map(answer).join("\n"),
  );
  await run(world, storeResults({ instanceId: INSTANCE, batchId, parts: 1 }));
  await run(world, releaseClaims({ instanceId: INSTANCE, retry: false }));
  world.sent.push(
    ...(await run(
      world,
      planApplies({ instanceId: INSTANCE, batchId, parts: 1 }),
    )),
  );
  return { world, messages: world.sent };
}

const reviewRows = (world: TestWorld) =>
  world.sqlite
    .prepare(
      "SELECT segment_id, status, error_type, words_added, words_removed, cost_usd, revision_id FROM segment_reviews ORDER BY segment_id",
    )
    .all() as {
    segment_id: string;
    status: string;
    error_type: string | null;
    words_added: number | null;
    words_removed: number | null;
    cost_usd: number;
    revision_id: number | null;
  }[];

const videoReviewCost = (world: TestWorld) =>
  (
    world.sqlite.prepare("SELECT review_cost_usd FROM videos").get() as {
      review_cost_usd: number | null;
    }
  ).review_cost_usd;

const segmentReviewSpend = (world: TestWorld) =>
  (
    world.sqlite
      .prepare("SELECT SUM(cost_usd) AS total FROM segment_reviews")
      .get() as { total: number }
  ).total;

// Replaces one word of a segment (a misheard word), keeping the count.
const fixWord = (text: string) => {
  const words = splitWords(text);
  words[1] = "الفقهاء";
  return words.join(" ");
};

describe("segment review", () => {
  it("sends each segment with its context and applies corrections with timings carried over", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        succeeded({
          segmentId: s.id,
          text: `<transcript>${fixWord(s.text)}</transcript>`,
        }),
    });
    const before = segments(world);
    const sent = JSON.parse(world.batches.created[0] ?? "") as {
      requests: {
        custom_id: string;
        params: {
          system: unknown;
          messages: { content: string | { text: string }[] }[];
        };
      }[];
    };
    expect(sent.requests).toHaveLength(before.length);
    expect(JSON.stringify(sent.requests[1]?.params.messages)).toContain("درس");
    expect(messages.every((m) => m.target === "segment")).toBe(true);

    for (const message of messages) {
      expect(await run(world, applySegmentReview(message))).toBe("applied");
    }
    const after = segments(world);
    expectAligned(after);
    for (const [i, row] of after.entries()) {
      const old = before[i];
      expect(row.id).toBe(old?.id);
      expect(row.start_ms).toBe(old?.start_ms);
      expect(row.end_ms).toBe(old?.end_ms);
      expect(row.text).toBe(fixWord(old?.text ?? ""));
      // Same word count: the replaced word takes the old word's timing.
      expect(row.word_times).toBe(old?.word_times);
      expect(row).toMatchObject({
        review_status: "applied",
        reviewed_at: expect.any(Number),
        review_words_added: 1,
        review_words_removed: 1,
      });
    }
    const reviews = reviewRows(world);
    expect(reviews.every((r) => r.status === "applied")).toBe(true);
    expect(reviews[0]).toMatchObject({ words_added: 1, words_removed: 1 });
    expect(reviews.every((r) => r.revision_id !== null)).toBe(true);
    expect(
      world.sqlite
        .prepare(
          "SELECT kind, calls, pages FROM spend_daily WHERE kind = 'review'",
        )
        .get(),
    ).toEqual({ kind: "review", calls: after.length, pages: after.length });
    // Reindexed with the corrected text.
    const doc = [...world.segmentSearch.docs.values()].find(
      (d) => d.segment_id === after[0]?.id,
    );
    expect(doc?.text).toBe(after[0]?.text);

    // A redelivered message changes nothing.
    expect(
      await run(world, applySegmentReview(messages[0] as ReviewApplyMessage)),
    ).toBe("duplicate");
  });

  it("realigns an answer that merged or split words, keeping the invariant", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) => {
        const words = splitWords(s.text);
        // Two words merged into one, and one split into two.
        const merged = [`${words[0]}${words[1]}`, ...words.slice(2)];
        merged.splice(3, 1, "ال", "علم");
        return succeeded({ segmentId: s.id, text: merged.join(" ") });
      },
    });
    for (const message of messages) {
      await run(world, applySegmentReview(message));
    }
    expectAligned(segments(world));
  });

  it("refuses answers that add harakat or change the word count a lot", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        s.idx === 0
          ? succeeded({ segmentId: s.id, text: s.text.replace("قال", "قَالَ") })
          : succeeded({
              segmentId: s.id,
              text: splitWords(s.text).slice(0, 5).join(" "),
            }),
    });
    const before = segments(world);
    for (const message of messages) {
      expect(await run(world, applySegmentReview(message))).toBe(
        "invalid_output",
      );
    }
    expect(segments(world).map((s) => s.text)).toEqual(
      before.map((s) => s.text),
    );
    const reasons = new Set(reviewRows(world).map((r) => r.error_type));
    expect(reasons).toEqual(new Set(["harakat_added", "word_count_changed"]));
  });

  it("never touches a segment hand-edited after it was sent, and requeues a changed one", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) => succeeded({ segmentId: s.id, text: fixWord(s.text) }),
    });
    const [edited, changed] = segments(world);
    world.sqlite
      .prepare("UPDATE video_segments SET text_edited_at = 5 WHERE id = ?")
      .run(edited?.id ?? "");
    world.sqlite
      .prepare(
        "UPDATE video_segments SET text = text || ' ثم' , word_times = ? WHERE id = ?",
      )
      .run(
        JSON.stringify([
          ...(JSON.parse(changed?.word_times ?? "[]") as number[]),
          9000,
          9010,
        ]),
        changed?.id ?? "",
      );
    const byId = new Map(messages.map((m) => [m.fileId, m]));
    expect(
      await run(
        world,
        applySegmentReview(byId.get(edited?.id ?? "") as ReviewApplyMessage),
      ),
    ).toBe("skipped_hand_edited");
    expect(
      await run(
        world,
        applySegmentReview(byId.get(changed?.id ?? "") as ReviewApplyMessage),
      ),
    ).toBe("stale");
    expect(
      world.sqlite.prepare("SELECT segment_id FROM segment_review_queue").all(),
    ).toEqual([{ segment_id: changed?.id }]);
    const rows = segments(world);
    expect(rows[0]?.text).toBe(edited?.text);
    expect(rows[1]?.text).toBe(`${changed?.text} ثم`);
  });

  it("puts an expired segment back in the queue for the next batch", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        JSON.stringify({
          custom_id: reviewCustomId({ instanceId: INSTANCE, fileId: s.id }),
          result: { type: "expired" },
        }),
    });
    for (const message of messages) {
      expect(await run(world, applySegmentReview(message))).toBe("expired");
    }
    const queued = world.sqlite
      .prepare("SELECT attempts, instance_id FROM segment_review_queue")
      .all() as { attempts: number; instance_id: string | null }[];
    expect(queued).toHaveLength(messages.length);
    expect(
      queued.every((q) => q.attempts === 1 && q.instance_id === null),
    ).toBe(true);
  });
});

describe("segment review apply steps", () => {
  it("applies a chunk of segments within a Free plan step's budget", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        succeeded({
          segmentId: s.id,
          text: `<transcript>${fixWord(s.text)}</transcript>`,
        }),
    });
    const chunks = applyChunks(messages);
    expect(chunks.flat()).toEqual(messages);
    expect(chunks.every((c) => c.length <= APPLY_CHUNK.segment)).toBe(true);

    let worst = { queries: 0, ms: 0 };
    for (const chunk of chunks) {
      world.queries.queries = 0;
      const started = performance.now();
      expect(await run(world, applyChunk(chunk))).toBe(chunk.length);
      const ms = performance.now() - started;
      worst = {
        queries: Math.max(worst.queries, world.queries.queries / chunk.length),
        ms: Math.max(worst.ms, ms / chunk.length),
      };
    }
    console.log(
      `segment apply: ${worst.queries} D1 queries and ${worst.ms.toFixed(2)} ms (Node, fake I/O) per segment`,
    );
    expect(APPLY_CHUNK.segment * worst.queries).toBeLessThanOrEqual(50);
    expect(reviewRows(world).every((r) => r.status === "applied")).toBe(true);
  });

  it("retries a chunk from the item that failed without applying the earlier ones twice", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        succeeded({
          segmentId: s.id,
          text: `<transcript>${fixWord(s.text)}</transcript>`,
        }),
    });
    const [chunk] = applyChunks(messages);
    if (!chunk || chunk.length < 3) throw new Error("chunk too small");
    // The second item's write fails once (D1 unreachable).
    let batches = 0;
    Object.defineProperty(world.faults, "batch", {
      get: () => {
        batches += 1;
        return batches === 2;
      },
    });
    const recorded = () =>
      reviewRows(world).filter((r) =>
        chunk.some((i) => i.fileId === r.segment_id),
      ).length;
    await expect(run(world, applyChunk(chunk))).rejects.toThrow();
    expect(recorded()).toBe(1);
    // The step's retry: the first item reads as recorded and is skipped.
    expect(await run(world, applyChunk(chunk))).toBe(chunk.length - 1);
    expect(recorded()).toBe(chunk.length);
    expect(
      world.sqlite
        .prepare("SELECT calls FROM spend_daily WHERE kind = 'review'")
        .get(),
    ).toEqual({ calls: chunk.length });
    // The video's running total counted each item once, retry included.
    expect(videoReviewCost(world)).toBeCloseTo(segmentReviewSpend(world), 12);
  });

  it("keeps the video's review total equal to its segments' reviews", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        s.idx % 2
          ? succeeded({
              segmentId: s.id,
              text: `<transcript>${s.text}</transcript>`,
            })
          : succeeded({
              segmentId: s.id,
              text: `<transcript>${fixWord(s.text)}</transcript>`,
            }),
    });
    expect(videoReviewCost(world)).toBeNull();
    for (const chunk of applyChunks(messages)) {
      await run(world, applyChunk(chunk));
    }
    // Applying the same results again (a replayed step) adds nothing.
    for (const chunk of applyChunks(messages)) {
      await run(world, applyChunk(chunk));
    }
    expect(segmentReviewSpend(world)).toBeGreaterThan(0);
    expect(videoReviewCost(world)).toBeCloseTo(segmentReviewSpend(world), 12);
  });

  it("records a chunk it gave up on without queueing it for review again", async () => {
    const { world, messages } = await reviewSegments({
      answer: (s) =>
        succeeded({
          segmentId: s.id,
          text: `<transcript>${fixWord(s.text)}</transcript>`,
        }),
    });
    const [chunk] = applyChunks(messages);
    if (!chunk) throw new Error("no chunk");
    const [first] = chunk;
    if (!first) throw new Error("empty chunk");
    await run(world, applyChunk([first]));
    await run(
      world,
      recordUnapplied({ messages: chunk, error: "Error: D1 unreachable" }),
    );
    const failed = world.sqlite
      .prepare(
        "SELECT file_id, kind, last_error FROM failed_messages ORDER BY file_id",
      )
      .all() as { file_id: string; kind: string; last_error: string }[];
    // The applied item isn't recorded; the rest are, with the error.
    expect(failed.map((f) => f.file_id).sort()).toEqual(
      chunk
        .slice(1)
        .map((m) => m.fileId)
        .sort(),
    );
    expect(failed.every((f) => f.kind === "review_apply")).toBe(true);
    expect(failed[0]?.last_error).toBe("Error: D1 unreachable");
    // Nothing goes back to the review queue: the results are already paid for.
    expect(
      world.sqlite
        .prepare("SELECT COUNT(*) AS n FROM segment_review_queue")
        .get(),
    ).toEqual({ n: 0 });
  });
});
