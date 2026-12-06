// The review Workflow's apply step (applyChunk) in workerd on real D1 and
// R2: the queries and D1 rows each applied page and segment costs, which the
// fakes in review.test.ts and videos-flow.test.ts can't count. Its own
// harness, so its seeds stay out of the others.

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REVIEW_MODEL } from "../../src/lib/cost";
import {
  type ReviewApplyMessage,
  reviewCustomId,
} from "../../src/review/message";
import { APPLY_CHUNK } from "../../src/review/steps";
import { type Harness, startHarness } from "./harness";
import { measured, seedBook, seedFiles } from "./support";

let h: Harness;
const NOW = Date.now();
const INSTANCE = "review-contract-1";
const BATCH = "msgbatch_contract";
const USAGE = {
  input_tokens: 1200,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 900,
  output_tokens: 300,
};

const perItem: Record<
  string,
  { roundTrips: number; statements: number; read: number; written: number }
> = {};

beforeAll(async () => {
  h = await startHarness();
});

afterAll(() => {
  console.log(`D1 per applied item: ${JSON.stringify(perItem, null, 2)}`);
  return h?.close();
});

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const succeededLine = ({ itemId, text }: { itemId: string; text: string }) =>
  JSON.stringify({
    custom_id: reviewCustomId({ instanceId: INSTANCE, fileId: itemId }),
    result: {
      type: "succeeded",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: REVIEW_MODEL,
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        usage: USAGE,
      },
    },
  });

// Writes the results JSONL and returns each item's line range in it, as
// planApplies finds them.
async function storeResults({
  key,
  lines,
}: {
  key: string;
  lines: string[];
}): Promise<{ offset: number; length: number }[]> {
  const encoder = new TextEncoder();
  await h.putObject({ key, body: lines.join("\n") });
  let offset = 0;
  return lines.map((line) => {
    const length = encoder.encode(line).length;
    const range = { offset, length };
    offset += length + 1;
    return range;
  });
}

async function applyMeasured({
  label,
  messages,
}: {
  label: string;
  messages: ReviewApplyMessage[];
}) {
  const { response, counts } = await measured({
    h,
    request: () =>
      h.fetch("/__test/apply-chunk", {
        method: "POST",
        body: JSON.stringify(messages),
      }),
  });
  expect(response.status).toBe(200);
  perItem[label] = {
    roundTrips: counts.d1RoundTrips / messages.length,
    statements: counts.d1Queries / messages.length,
    read: counts.d1RowsRead / messages.length,
    written: counts.d1RowsWritten / messages.length,
  };
  return counts;
}

describe("page review apply step", () => {
  const BOOK = "apply-book";
  const page = (i: number) =>
    `${i} كتاب الطهارة\n\n---\n\n${Array.from({ length: 30 }, (_, n) => `فصل ${n}: قال المصنف رحمه الله تعالى في بيان أحكام الماء طهور`).join("\n")}`;
  const fileIds = Array.from(
    { length: APPLY_CHUNK.page },
    (_, i) => `apply-p${i}`,
  );

  beforeAll(async () => {
    await seedBook({ h, id: BOOK });
    await seedFiles({
      h,
      bookId: BOOK,
      files: fileIds.map((fileId, i) => ({
        fileId,
        page: i + 1,
        text: page(i),
        updatedAt: NOW,
      })),
    });
  });

  it("applies a full chunk of pages in a few queries each", async () => {
    const resultsKey = `reviews/${INSTANCE}/pages.jsonl`;
    const lines = await storeResults({
      key: resultsKey,
      lines: fileIds.map((fileId, i) =>
        succeededLine({
          itemId: fileId,
          text: page(i).replaceAll("الماء طهور", "الماءُ طَهورٌ"),
        }),
      ),
    });
    const messages = fileIds.map(
      (fileId, i): ReviewApplyMessage => ({
        kind: "review_apply",
        batchId: BATCH,
        fileId,
        customId: reviewCustomId({ instanceId: INSTANCE, fileId }),
        bookId: BOOK,
        effort: "low",
        attempt: 0,
        textSha: sha256(page(i)),
        resultsKey,
        line: lines[i] ?? null,
      }),
    );

    const counts = await applyMeasured({ label: "page", messages });

    // Free plan: 50 D1 queries per invocation, a batch counting once.
    expect(counts.d1RoundTrips).toBeLessThanOrEqual(4 * messages.length);
    expect(counts.d1RoundTrips).toBeLessThanOrEqual(50);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(12 * messages.length);
    expect(counts.d1RowsWritten).toBeLessThanOrEqual(12 * messages.length);
    const reviews = await h.query<{ status: string }>(
      `SELECT status FROM page_reviews WHERE file_id IN (${fileIds.map(() => "?").join(",")})`,
      fileIds,
    );
    expect(reviews.map((r) => r.status)).toEqual(fileIds.map(() => "applied"));
  });
});

describe("segment review apply step", () => {
  const VIDEO = "apply-video";
  const TEXT = "قال الشيخ رحمه";
  const segmentIds = Array.from(
    { length: APPLY_CHUNK.segment },
    (_, i) => `${VIDEO}-s${i}`,
  );

  beforeAll(async () => {
    await h.sql([
      {
        sql: `INSERT INTO videos (id, youtube_id, url, title, channel, duration_ms, status,
                                  segment_count, word_count, transcript_key, created_at, updated_at)
              VALUES (?, 'applyVideo01', 'https://www.youtube.com/watch?v=applyVideo01',
                      'محاضرة', 'قناة', ?, 'done', ?, ?, ?, ?, ?)`,
        params: [
          VIDEO,
          segmentIds.length * 60_000,
          segmentIds.length,
          segmentIds.length * 3,
          `videos/${VIDEO}/transcript.json`,
          NOW,
          NOW,
        ],
      },
      ...segmentIds.map((id, i) => ({
        sql: `INSERT INTO video_segments (id, video_id, idx, start_ms, end_ms, chapter_idx, speaker,
                                          text, word_times, uncertain, updated_at)
              VALUES (?, ?, ?, ?, ?, NULL, 'speaker_0', ?, '[0,40,50,90,100,150]', NULL, ?)`,
        params: [id, VIDEO, i, i * 60_000, i * 60_000 + 59_000, TEXT, NOW],
      })),
    ]);
  });

  it("applies a full chunk of segments in a few queries each", async () => {
    const resultsKey = `reviews/${INSTANCE}/segments.jsonl`;
    const lines = await storeResults({
      key: resultsKey,
      lines: segmentIds.map((id) =>
        succeededLine({
          itemId: id,
          text: "<transcript>قال الفقهاء رحمه</transcript>",
        }),
      ),
    });
    const messages = segmentIds.map(
      (id, i): ReviewApplyMessage => ({
        kind: "review_apply",
        target: "segment",
        batchId: BATCH,
        fileId: id,
        customId: reviewCustomId({ instanceId: INSTANCE, fileId: id }),
        bookId: VIDEO,
        effort: "low",
        attempt: 0,
        textSha: sha256(TEXT),
        resultsKey,
        line: lines[i] ?? null,
      }),
    );

    const counts = await applyMeasured({ label: "segment", messages });

    expect(counts.d1RoundTrips).toBeLessThanOrEqual(5 * messages.length);
    expect(counts.d1RoundTrips).toBeLessThanOrEqual(50);
    expect(counts.d1RowsRead).toBeLessThanOrEqual(16 * messages.length);
    expect(counts.d1RowsWritten).toBeLessThanOrEqual(12 * messages.length);
    const reviews = await h.query<{ status: string }>(
      `SELECT status FROM segment_reviews WHERE segment_id IN (${segmentIds.map(() => "?").join(",")})`,
      segmentIds,
    );
    expect(reviews.map((r) => r.status)).toEqual(
      segmentIds.map(() => "applied"),
    );
    const texts = await h.query<{ text: string }>(
      "SELECT text FROM video_segments WHERE video_id = ? ORDER BY idx",
      [VIDEO],
    );
    expect(texts.every((t) => t.text === "قال الفقهاء رحمه")).toBe(true);
  });
});
