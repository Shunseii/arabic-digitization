// CPU per review Workflow step for the largest batch the Workflow sends:
// REVIEW_BATCH_PAGES full pages plus REVIEW_BATCH_SEGMENTS segments. Each
// step's program runs here exactly as the Workflow runs it, on the fakes, so
// the times include the fake D1 and R2 (in-process SQLite and maps), which in
// production are I/O and don't count as CPU: they are an upper bound.
//
// The segments come from a synthetic transcript; set REVIEW_BENCH_TRANSCRIPT
// to an ElevenLabs response (JSON) to use real speech instead. It is read at
// run time and never committed.

import { readFileSync } from "node:fs";
import { Effect, Logger } from "effect";
import { describe, expect, it } from "vitest";
import type { AppServices } from "../src/effect/services";
import { REVIEW_MODEL } from "../src/lib/cost";
import { reviewCustomId } from "../src/review/message";
import {
  applyChunk,
  applyChunks,
  checkBatch,
  claimItems,
  finalizeBatch,
  PREPARE_CHUNK_PAGES,
  PREPARE_CHUNK_SEGMENTS,
  planApplies,
  preparePart,
  prepareSegmentPart,
  REVIEW_BATCH_PAGES,
  REVIEW_BATCH_SEGMENTS,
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
} from "../src/videos/ingest";
import type { SegmenterState } from "../src/videos/segment";
import { makeWorld, type TestWorld } from "./support/fakes";
import { syntheticResponse, syntheticWords } from "./support/transcript";

const INSTANCE = "review-cpu";
const STEADY_RUNS = 3;
const BOOK = "cpu-book";

const run = <A, E>(
  world: TestWorld,
  program: Effect.Effect<A, E, AppServices>,
) =>
  Effect.runPromise(
    program.pipe(Effect.provide(world.layer), Effect.provide(Logger.layer([]))),
  );

// A full scanned page: about 300 words.
const page = (n: number) =>
  `${n} كتاب الطهارة\n\n---\n\n${Array.from(
    { length: 30 },
    (_, i) =>
      `فصل ${i}: قال المصنف رحمه الله تعالى في بيان أحكام المياه، الماء طهور لا ينجسه شيء`,
  ).join("\n")}`;

const transcriptBytes = (): Uint8Array => {
  const path = process.env.REVIEW_BENCH_TRANSCRIPT;
  if (path) return readFileSync(path);
  // About an 8-minute talk, like the one video in production.
  return new TextEncoder().encode(
    syntheticResponse(syntheticWords({ words: 1_100, sentenceWords: 14 })),
  );
};

// Ingests one video the way its Workflow does; its segments are queued for
// review (review is on by default).
async function ingestVideo({
  world,
  id,
  bytes,
}: {
  world: TestWorld;
  id: string;
  bytes: Uint8Array;
}): Promise<number> {
  world.sqlite
    .prepare(
      `INSERT INTO videos (id, youtube_id, url, title, duration_ms, status, created_at, updated_at)
       VALUES (?, ?, ?, 'درس', 0, 'transcribing', 1, 1)`,
    )
    .run(id, id, `https://www.youtube.com/watch?v=${id}`);
  world.videoSources.transcripts.push({ bytes });
  const transcribed = await run(world, transcribeVideo(id));
  if (!transcribed) throw new Error("video gone");
  let offset = transcribed.wordsOffset;
  let state: SegmenterState | null = null;
  let segments = 0;
  let words = 0;
  for (;;) {
    const slice: SegmentedSlice = await run(
      world,
      segmentSlice({
        videoId: id,
        offset,
        totalBytes: transcribed.totalBytes,
        state,
        chapterStartsMs: transcribed.chapterStartsMs,
      }),
    );
    segments += slice.segments;
    words += slice.words;
    offset = slice.offset;
    state = slice.state;
    if (slice.done) break;
  }
  let fromIdx: number | null = 0;
  while (fromIdx !== null) {
    fromIdx = await run(world, indexSegmentsFrom({ videoId: id, fromIdx }));
  }
  await run(world, finishVideo({ videoId: id, segments, words }));
  return segments;
}

const resultLine = ({ id, text }: { id: string; text: string }) =>
  JSON.stringify({
    custom_id: reviewCustomId({ instanceId: INSTANCE, fileId: id }),
    result: {
      type: "succeeded",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: REVIEW_MODEL,
        content: [
          { type: "thinking", thinking: "", signature: "sig" },
          { type: "text", text },
        ],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 5200,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 2100,
          output_tokens: 900,
        },
      },
    },
  });

// A misheard word replaced, keeping the count.
const fixWord = (text: string) => {
  const words = splitWords(text);
  words[1] = "الفقهاء";
  return words.join(" ");
};

async function fullBatchWorld(): Promise<TestWorld> {
  const world = makeWorld();
  world.sqlite
    .prepare(
      "INSERT INTO books (id, title, created_at, review_enabled) VALUES (?, 'Book', 1, 1)",
    )
    .run(BOOK);
  for (let i = 0; i < REVIEW_BATCH_PAGES; i++) {
    const fileId = `page-${String(i).padStart(3, "0")}`;
    const textKey = `books/${BOOK}/text/${fileId}.md`;
    world.sqlite
      .prepare(
        `INSERT INTO files (file_id, book_id, r2_key, state, text_key, page_number, preview, created_at, updated_at)
         VALUES (?, ?, ?, 'done', ?, ?, 'p', 1, 1)`,
      )
      .run(fileId, BOOK, `books/${BOOK}/scans/${fileId}`, textKey, i + 1);
    world.bucket.putMarkdown({ key: textKey, text: page(i) });
    world.sqlite
      .prepare(
        "INSERT INTO review_queue (file_id, book_id, queued_at) VALUES (?, ?, ?)",
      )
      .run(fileId, BOOK, i + 1);
  }
  const bytes = transcriptBytes();
  let segments = 0;
  for (let v = 0; segments < REVIEW_BATCH_SEGMENTS; v++) {
    segments += await ingestVideo({ world, id: `vid-${v}`, bytes });
  }
  return world;
}

interface StepTime {
  name: string;
  ms: number;
}

// Runs every step of one review run in order, timing each.
async function timeRun(world: TestWorld): Promise<StepTime[]> {
  const times: StepTime[] = [];
  const timed = async <A, E>(
    name: string,
    program: Effect.Effect<A, E, AppServices>,
  ): Promise<A> => {
    const start = performance.now();
    const result = await run(world, program);
    times.push({ name, ms: performance.now() - start });
    return result;
  };

  const { fileIds, segmentIds } = await timed("select", claimItems(INSTANCE));
  const pageParts = Math.ceil(fileIds.length / PREPARE_CHUNK_PAGES);
  let pages = 0;
  for (let index = 0; index < pageParts; index++) {
    const chunk = fileIds.slice(
      index * PREPARE_CHUNK_PAGES,
      (index + 1) * PREPARE_CHUNK_PAGES,
    );
    pages += (
      await timed(
        `prepare-${index}`,
        preparePart({ instanceId: INSTANCE, index, fileIds: chunk }),
      )
    ).pages;
  }
  const segmentParts = Math.ceil(segmentIds.length / PREPARE_CHUNK_SEGMENTS);
  let segments = 0;
  for (let i = 0; i < segmentParts; i++) {
    const index = pageParts + i;
    const chunk = segmentIds.slice(
      i * PREPARE_CHUNK_SEGMENTS,
      (i + 1) * PREPARE_CHUNK_SEGMENTS,
    );
    segments +=
      (
        await timed(
          `prepare-${index}`,
          prepareSegmentPart({
            instanceId: INSTANCE,
            index,
            segmentIds: chunk,
          }),
        )
      ).segments ?? 0;
  }
  const parts = pageParts + segmentParts;
  const { batchId } = await timed(
    "submit",
    submitBatch({ instanceId: INSTANCE, parts, pages, segments }),
  );

  const texts = new Map(
    (
      world.sqlite.prepare("SELECT id, text FROM video_segments").all() as {
        id: string;
        text: string;
      }[]
    ).map((s) => [s.id, s.text]),
  );
  world.batches.results = new TextEncoder().encode(
    [
      ...fileIds.map((id, i) =>
        resultLine({
          id,
          text: page(i).replaceAll("الماء طهور", "الماءُ طَهورٌ"),
        }),
      ),
      ...segmentIds.map((id) =>
        resultLine({
          id,
          text: `<transcript>${fixWord(texts.get(id) ?? "")}</transcript>`,
        }),
      ),
    ].join("\n"),
  );
  const total = pages + segments;
  world.batches.statuses = [
    {
      processingStatus: "ended",
      counts: {
        processing: 0,
        succeeded: total,
        errored: 0,
        canceled: 0,
        expired: 0,
      },
      endedAt: 1,
    },
  ];
  await timed(
    "check-0",
    checkBatch({ instanceId: INSTANCE, batchId, previous: null }),
  );
  const results = await timed(
    "results",
    storeResults({ instanceId: INSTANCE, batchId, parts }),
  );
  await timed("release", releaseClaims({ instanceId: INSTANCE, retry: false }));
  const plan = await timed(
    "plan",
    planApplies({ instanceId: INSTANCE, batchId, parts }),
  );
  for (const [index, chunk] of applyChunks(plan).entries()) {
    const kind =
      chunk[0]?.target === "segment" ? "apply-segments" : "apply-pages";
    await timed(`${kind}-${index}`, applyChunk(chunk));
  }
  await timed(
    "finalize",
    finalizeBatch({
      instanceId: INSTANCE,
      ended: true,
      resultsKey: results.key,
      checks: 1,
      steps: times.length,
    }),
  );
  return times;
}

const byKind = (times: StepTime[]) => {
  const kinds = new Map<string, number[]>();
  for (const { name, ms } of times) {
    const kind = name.replace(/-\d+$/, "");
    kinds.set(kind, [...(kinds.get(kind) ?? []), ms]);
  }
  return kinds;
};

const median = (ms: readonly number[]) =>
  [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)] ?? 0;

const summarize = (times: StepTime[]) =>
  [...byKind(times)]
    .map(
      ([kind, ms]) =>
        `${kind.padEnd(14)} ${String(ms.length).padStart(3)} step(s)  max ${Math.max(...ms).toFixed(2)} ms  median ${median(ms).toFixed(2)} ms`,
    )
    .join("\n");

describe("CPU per review Workflow step (full batch)", () => {
  it(`keeps every step of a ${REVIEW_BATCH_PAGES}-page, ${REVIEW_BATCH_SEGMENTS}-segment batch well inside 10 ms`, async () => {
    // The first run pays the JIT's warm-up. The steady state is each step's
    // fastest of three more runs, so a pause from other work on the machine
    // (a parallel test file, GC) doesn't count against the step.
    const cold = await timeRun(await fullBatchWorld());
    console.log(`review steps, first run (cold JIT):\n${summarize(cold)}`);
    const runs: StepTime[][] = [];
    for (let i = 0; i < STEADY_RUNS; i++) {
      runs.push(await timeRun(await fullBatchWorld()));
    }
    const times = (runs[0] ?? []).map(({ name }, i) => ({
      name,
      ms: Math.min(...runs.map((run) => run[i]?.ms ?? Infinity)),
    }));
    console.log(`review steps (fake I/O included):\n${summarize(times)}`);
    // Every step well inside 10 ms, the typical one inside half of it. The
    // first run is only logged: a cold isolate's first page apply also pays
    // the diff library's warm-up (about 4 ms more on a laptop).
    const heaviest = times.reduce((a, b) => (b.ms > a.ms ? b : a));
    expect(heaviest.ms, heaviest.name).toBeLessThan(8);
    for (const [kind, ms] of byKind(times)) {
      expect(median(ms), `${kind} median`).toBeLessThan(5);
    }
  }, 120_000);
});
