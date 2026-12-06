import { describe, expect, it } from "vitest";
import {
  parseStoredTimes,
  realignTimes,
  remapUncertain,
  splitWords,
  toAbsoluteMs,
} from "../src/videos/align";
import {
  initialSegmenterState,
  RUNAWAY_SENTENCE_CS,
  type SegmentDraft,
  type SegmenterState,
  segmentWords,
  toRecord,
  toWords,
  type Word,
} from "../src/videos/segment";
import {
  locateTranscript,
  type RawWord,
  readWordSlice,
} from "../src/videos/transcript";
import {
  parseChapters,
  parseIsoDuration,
  parseYoutubeId,
  timestampUrl,
} from "../src/videos/youtube";
import { syntheticResponse, syntheticWords } from "./support/transcript";

const ID = "ti0Ovt6M0-k";

describe("parseYoutubeId", () => {
  it.each([
    [`https://www.youtube.com/watch?v=${ID}`, ID],
    [`https://youtube.com/watch?v=${ID}&t=42s&list=PL1`, ID],
    [`https://m.youtube.com/watch?v=${ID}`, ID],
    [`https://youtu.be/${ID}?si=abc`, ID],
    [`youtu.be/${ID}`, ID],
    [`https://www.youtube.com/shorts/${ID}`, ID],
    [`https://www.youtube.com/live/${ID}?feature=share`, ID],
    [`https://www.youtube.com/embed/${ID}`, ID],
    [`  ${ID}  `, ID],
  ])("reads %s", (input, id) => {
    expect(parseYoutubeId(input)).toBe(id);
  });

  it.each([
    "https://vimeo.com/123456",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/channel/UC123",
    `https://evil.example/watch?v=${ID}`,
    "not a url",
    "",
  ])("refuses %s", (input) => {
    expect(parseYoutubeId(input)).toBeNull();
  });

  it("builds a link to a time in whole seconds", () => {
    expect(timestampUrl({ youtubeId: ID, ms: 83_999 })).toBe(
      `https://youtu.be/${ID}?t=83`,
    );
  });
});

describe("parseIsoDuration", () => {
  it.each([
    ["PT8M3S", 483_000],
    ["PT1H2M3S", 3_723_000],
    ["PT45S", 45_000],
    ["P1DT2H", 93_600_000],
    ["PT0S", 0],
  ])("%s is %d ms", (value, ms) => {
    expect(parseIsoDuration(value)).toBe(ms);
  });

  it.each(["", "P", "PT", "8:03", "PT8M3"])("refuses %s", (value) => {
    expect(parseIsoDuration(value)).toBeNull();
  });
});

describe("parseChapters", () => {
  const durationMs = 30 * 60_000;

  it("reads timestamped lines starting at 0:00", () => {
    const description = [
      "درس في الفقه",
      "",
      "0:00 المقدمة",
      "03:15 - الباب الأول",
      "(12:40) الباب الثاني",
      "1:02:03 الخاتمة",
      "تابعونا",
    ].join("\n");
    expect(parseChapters({ description, durationMs: 2 * 60 * 60_000 })).toEqual(
      [
        { start_ms: 0, title: "المقدمة" },
        { start_ms: 195_000, title: "الباب الأول" },
        { start_ms: 760_000, title: "الباب الثاني" },
        { start_ms: 3_723_000, title: "الخاتمة" },
      ],
    );
  });

  it("reads Arabic-Indic digits", () => {
    const description = "٠:٠٠ أ\n٢:٠٠ ب\n٥:٣٠ ج";
    expect(parseChapters({ description, durationMs })).toEqual([
      { start_ms: 0, title: "أ" },
      { start_ms: 120_000, title: "ب" },
      { start_ms: 330_000, title: "ج" },
    ]);
  });

  it.each([
    ["fewer than three", "0:00 a\n5:00 b"],
    ["not starting at 0:00", "0:05 a\n5:00 b\n9:00 c"],
    ["a chapter under 10 s", "0:00 a\n0:05 b\n9:00 c"],
    ["not ascending", "0:00 a\n9:00 b\n5:00 c"],
    ["the last under 10 s before the end", "0:00 a\n5:00 b\n29:55 c"],
  ])("gives none when %s", (_why, description) => {
    expect(parseChapters({ description, durationMs })).toBeNull();
  });
});

const encoder = new TextEncoder();

function readAllWords({
  bytes,
  sliceBytes,
}: {
  bytes: Uint8Array;
  sliceBytes: number;
}): { words: RawWord[]; slices: number } {
  const layout = locateTranscript(bytes);
  if (!layout) throw new Error("no words array");
  const words: RawWord[] = [];
  let offset = layout.wordsOffset;
  let slices = 0;
  for (;;) {
    const slice = readWordSlice(bytes.subarray(offset, offset + sliceBytes));
    slices++;
    words.push(...slice.words);
    offset += slice.consumed;
    if (slice.ended || offset >= bytes.length) break;
    if (slice.consumed === 0) throw new Error("no progress");
  }
  return { words, slices };
}

describe("transcript slices", () => {
  it("finds the words array and the fields after it", () => {
    const words = syntheticWords({ words: 50 });
    const bytes = encoder.encode(syntheticResponse(words));
    expect(locateTranscript(bytes)).toMatchObject({
      audioDurationSecs: words.at(-1)?.end,
      transcriptionId: "synthetic-transcription",
      languageCode: "ara",
      totalBytes: bytes.length,
    });
  });

  it.each([
    401, 1000, 4096,
  ])("reads every word exactly once in %d-byte slices, even mid-character", (sliceBytes) => {
    const source = syntheticWords({ words: 300 });
    const bytes = encoder.encode(syntheticResponse(source));
    const { words } = readAllWords({ bytes, sliceBytes });
    expect(words).toEqual(source);
  });

  it("is not fooled by braces and quotes inside a word", () => {
    const source = syntheticWords({ words: 5 });
    const first = source[0];
    if (first) first.text = 'a"}],{"b\\';
    const bytes = encoder.encode(syntheticResponse(source));
    expect(readAllWords({ bytes, sliceBytes: 400 }).words).toEqual(source);
  });

  it("consumes nothing when a slice holds no whole object", () => {
    const bytes = encoder.encode(
      syntheticResponse(syntheticWords({ words: 5 })),
    );
    const layout = locateTranscript(bytes);
    const slice = readWordSlice(
      bytes.subarray(layout?.wordsOffset ?? 0, (layout?.wordsOffset ?? 0) + 60),
    );
    expect(slice).toEqual({ words: [], consumed: 0, ended: false });
  });
});

const word = ({
  text,
  start,
  end = start + 30,
  speaker = "speaker_0",
}: {
  text: string;
  start: number;
  end?: number;
  speaker?: string;
}): Word => ({ text, start, end, logprob: -0.01, speaker });

function segmentAll({
  words,
  chapterStartsMs = [],
  sliceWords = Number.POSITIVE_INFINITY,
}: {
  words: Word[];
  chapterStartsMs?: number[];
  sliceWords?: number;
}): SegmentDraft[] {
  let state: SegmenterState = initialSegmenterState();
  const out: SegmentDraft[] = [];
  const size = Math.min(sliceWords, Math.max(words.length, 1));
  for (let i = 0; i < words.length || i === 0; i += size) {
    const step = segmentWords({
      state,
      words: words.slice(i, i + size),
      chapterStartsMs,
      final: i + size >= words.length,
    });
    // The state crosses a Workflow step boundary as JSON.
    state = JSON.parse(JSON.stringify(step.state)) as SegmenterState;
    out.push(...step.segments);
  }
  return out;
}

const lengthSeconds = (s: SegmentDraft) => (s.end - s.start) / 100;
const sentenceEnds = (s: SegmentDraft) =>
  /[.?!؟]$/.test(s.words.at(-1)?.text ?? "");

describe("segmentWords", () => {
  const lecture = toWords(syntheticWords({ words: 3000, sentenceWords: 13 }));

  it("groups whole sentences into 30-90 s and keeps every word once", () => {
    const segments = segmentAll({ words: lecture });
    expect(segments.flatMap((s) => s.words)).toEqual(lecture);
    expect(segments.map((s) => s.idx)).toEqual(segments.map((_, i) => i));
    for (const segment of segments.slice(0, -1)) {
      expect(sentenceEnds(segment)).toBe(true);
      expect(lengthSeconds(segment)).toBeGreaterThanOrEqual(30);
      expect(lengthSeconds(segment)).toBeLessThanOrEqual(90);
    }
  });

  it("gives the same segments whatever the slice size", () => {
    const whole = segmentAll({ words: lecture });
    for (const sliceWords of [1, 7, 550]) {
      expect(segmentAll({ words: lecture, sliceWords })).toEqual(whole);
    }
  });

  it("never lets a segment span a chapter start", () => {
    const chapterStartsMs = [0, 200_000, 290_000, 700_000];
    const segments = segmentAll({ words: lecture, chapterStartsMs });
    for (const segment of segments) {
      const chapters = new Set(
        segment.words.map(
          (w) => chapterStartsMs.filter((ms) => ms / 10 <= w.start).length - 1,
        ),
      );
      expect(chapters.size).toBe(1);
      expect([...chapters][0]).toBe(segment.chapterIdx);
    }
    expect(segments.map((s) => s.chapterIdx)).toContain(2);
  });

  it("merges a short final segment into the previous one", () => {
    // 100 words of 40 cs = 40 s in sentences of 10 words: the last sentence
    // would make a 4 s tail.
    const words = toWords(syntheticWords({ words: 165, sentenceWords: 10 }));
    const segments = segmentAll({ words });
    expect(lengthSeconds(segments.at(-1) as SegmentDraft)).toBeGreaterThan(15);
    expect(segments.flatMap((s) => s.words)).toEqual(words);
  });

  it("cuts a runaway sentence at its last comma", () => {
    const words: Word[] = [];
    for (let i = 0; i < 500; i++) {
      words.push(
        word({ text: i % 50 === 49 ? `ك${i}،` : `ك${i}`, start: i * 40 }),
      );
    }
    const segments = segmentAll({ words });
    expect(segments.flatMap((s) => s.words)).toEqual(words);
    for (const segment of segments) {
      expect(segment.end - segment.start).toBeLessThanOrEqual(
        RUNAWAY_SENTENCE_CS + 100,
      );
    }
    expect(segments[0]?.words.at(-1)?.text.endsWith("،")).toBe(true);
  });

  it("keeps each segment's main speaker", () => {
    const words = toWords(
      syntheticWords({ words: 400, sentenceWords: 10, speakerEvery: 200 }),
    );
    const speakers = segmentAll({ words }).map((s) => s.speaker);
    expect(speakers[0]).toBe("speaker_0");
    expect(speakers.at(-1)).toBe("speaker_1");
  });

  it("stores text that splits into exactly the timed words", () => {
    for (const segment of segmentAll({ words: lecture })) {
      const record = toRecord(segment);
      expect(splitWords(record.text).length * 2).toBe(record.wordTimes.length);
      expect(record.wordTimes[0]).toBe(0);
      expect(record.startMs).toBe(segment.start * 10);
    }
  });

  it("splits a token with a space inside into timed words", () => {
    expect(
      toWords([
        { text: "في هذا", start: 1, end: 2, type: "word" },
        { text: "(تصفيق)", start: 2, end: 3, type: "audio_event" },
      ]).map((w) => [w.text, w.start, w.end]),
    ).toEqual([
      ["في", 100, 150],
      ["هذا", 150, 200],
    ]);
  });
});

describe("realignTimes", () => {
  const oldWords = ["قال", "العلماء", "في", "هذه", "المسألة."];
  const oldTimes = [0, 10, 12, 30, 32, 40, 42, 50, 52, 80];

  it("keeps an unchanged text's timings", () => {
    expect(
      realignTimes({ oldWords, oldTimes, newWords: oldWords }).times,
    ).toEqual(oldTimes);
  });

  it("gives a replaced word the old word's timing", () => {
    const newWords = ["قال", "العلماءُ", "في", "هذه", "المسألة."];
    expect(realignTimes({ oldWords, oldTimes, newWords }).times).toEqual(
      oldTimes,
    );
  });

  it("interpolates an inserted word between its neighbours", () => {
    const newWords = ["قال", "العلماء", "في", "مثل", "هذه", "المسألة."];
    expect(realignTimes({ oldWords, oldTimes, newWords }).times).toEqual([
      0, 10, 12, 30, 32, 40, 40, 42, 42, 50, 52, 80,
    ]);
  });

  it("drops a deleted word's timing", () => {
    const newWords = ["قال", "العلماء", "هذه", "المسألة."];
    expect(realignTimes({ oldWords, oldTimes, newWords }).times).toEqual([
      0, 10, 12, 30, 42, 50, 52, 80,
    ]);
  });

  it("shares a replaced run's span when its length changes", () => {
    const newWords = ["قال", "أهل", "العلم", "الكبار", "هذه", "المسألة."];
    expect(realignTimes({ oldWords, oldTimes, newWords }).times).toEqual([
      0, 10, 12, 21, 21, 31, 31, 40, 42, 50, 52, 80,
    ]);
  });

  it("keeps uncertain flags only on unchanged words", () => {
    const newWords = ["قال", "العلماءُ", "في", "هذه", "المسألة."];
    const { kept } = realignTimes({ oldWords, oldTimes, newWords });
    expect(remapUncertain({ uncertain: [1, 3], kept })).toEqual([3]);
  });

  it("holds the word-count invariant for any edit", () => {
    const vocabulary = ["أ", "ب", "ت", "ث", "ج", "ح", "خ", "د."];
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const pick = () => vocabulary[random(vocabulary.length)] ?? "أ";
    for (let trial = 0; trial < 500; trial++) {
      const before = Array.from({ length: 1 + random(30) }, pick);
      const times = before.flatMap((_, i) => [i * 50, i * 50 + 40]);
      const after = [...before];
      for (let edit = random(6); edit > 0; edit--) {
        const at = random(after.length + 1);
        const kind = random(3);
        if (kind === 0) after.splice(at, 0, pick());
        else if (kind === 1 && after.length > 0) after.splice(at, 1);
        else if (after.length > 0)
          after[Math.min(at, after.length - 1)] = pick();
      }
      const { times: realigned } = realignTimes({
        oldWords: before,
        oldTimes: times,
        newWords: splitWords(after.join(" ")),
      });
      expect(realigned.length).toBe(splitWords(after.join(" ")).length * 2);
      for (let i = 0; i < realigned.length; i += 2) {
        expect(realigned[i + 1] ?? 0).toBeGreaterThanOrEqual(realigned[i] ?? 0);
        if (i > 0) {
          expect(realigned[i] ?? 0).toBeGreaterThanOrEqual(
            realigned[i - 1] ?? 0,
          );
        }
      }
    }
  });

  it("converts stored relative centiseconds to absolute ms", () => {
    expect(
      toAbsoluteMs({
        startMs: 60_000,
        times: parseStoredTimes("[0,52,56,82]"),
      }),
    ).toEqual([60_000, 60_520, 60_560, 60_820]);
  });
});

describe("CPU per Workflow step (2-hour lecture)", () => {
  // 15,000 words is about two hours of speech: about 3.5 MB of JSON.
  const bytes = encoder.encode(
    syntheticResponse(syntheticWords({ words: 15_000 })),
  );
  const SLICE_BYTES = 128 * 1024;

  it("locates the words array and reads each slice in a few ms", () => {
    const timings: number[] = [];
    const locateStart = performance.now();
    const layout = locateTranscript(bytes);
    const locateMs = performance.now() - locateStart;
    if (!layout) throw new Error("no layout");
    let offset = layout.wordsOffset;
    let state = initialSegmenterState();
    let segments = 0;
    for (;;) {
      const start = performance.now();
      const slice = readWordSlice(bytes.subarray(offset, offset + SLICE_BYTES));
      offset += slice.consumed;
      const final = slice.ended || offset >= bytes.length;
      const step = segmentWords({
        state,
        words: toWords(slice.words),
        chapterStartsMs: [],
        final,
      });
      const records = step.segments.map(toRecord);
      const carried = JSON.stringify(step.state);
      state = JSON.parse(carried) as SegmenterState;
      segments += records.length;
      timings.push(performance.now() - start);
      if (final) break;
    }
    console.log(
      `2 h lecture: ${bytes.length} bytes, ${timings.length} slices, ${segments} segments; locate ${locateMs.toFixed(2)} ms; per slice max ${Math.max(...timings).toFixed(2)} ms, median ${timings.sort((a, b) => a - b)[Math.floor(timings.length / 2)]?.toFixed(2)} ms`,
    );
    expect(segments).toBeGreaterThan(60);
    // Steady state well inside 10 ms (the first slice also pays warm-up).
    expect(timings[Math.floor(timings.length / 2)]).toBeLessThan(5);
  });
});
