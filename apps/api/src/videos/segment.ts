// Splits a transcript's words into segments: whole sentences grouped into
// roughly 30-90 s, cut at chapter starts first. Pauses aren't used (edited
// videos have their silences cut). It runs incrementally, one slice of words
// at a time, carrying its state between Workflow steps, so a long lecture
// never has to be held in one step.

import type { RawWord } from "./transcript";

// Times are centiseconds, ElevenLabs' resolution, to keep the state small.
export interface Word {
  text: string;
  start: number;
  end: number;
  logprob: number;
  speaker: string | null;
}

export interface SegmentDraft {
  idx: number;
  start: number;
  end: number;
  chapterIdx: number | null;
  speaker: string | null;
  words: Word[];
}

export interface SegmenterState {
  nextIdx: number;
  // Words of the sentence being read (no end punctuation yet).
  sentence: Word[];
  // Whole sentences of the segment being built.
  current: Word[];
  // The last finished segment, held back so a short final segment can merge
  // into it.
  held: SegmentDraft | null;
}

export const SEGMENT_MIN_CS = 30 * 100;
export const SEGMENT_TARGET_CS = 60 * 100;
export const SEGMENT_MAX_CS = 90 * 100;
// A sentence with no end punctuation for this long is split (at its last
// comma if it has one).
export const RUNAWAY_SENTENCE_CS = 150 * 100;
// A final segment shorter than this joins the previous one (same chapter).
export const SHORT_TAIL_CS = 15 * 100;
// Words with a lower log-probability are passed to the review as hints.
export const UNCERTAIN_LOGPROB = -0.3;

export const initialSegmenterState = (): SegmenterState => ({
  nextIdx: 0,
  sentence: [],
  current: [],
  held: null,
});

const SENTENCE_END = /[.?!؟…]["'”’»)\]]*$/;
const CLAUSE_END = /[،,؛;:]["'”’»)\]]*$/;

const toCs = (seconds: number) => Math.round(seconds * 100);

// Spoken words only: spacing and audio events are dropped. A token with
// whitespace inside (never seen, but possible) becomes several words sharing
// its time evenly, so a segment's text always splits into exactly its words.
export function toWords(raw: readonly RawWord[]): Word[] {
  const words: Word[] = [];
  for (const token of raw) {
    if (token.type !== "word") continue;
    const parts = token.text.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    const start = toCs(token.start);
    const end = Math.max(start, toCs(token.end));
    const step = (end - start) / parts.length;
    parts.forEach((text, i) => {
      words.push({
        text,
        start: Math.round(start + step * i),
        end: Math.round(start + step * (i + 1)),
        logprob: token.logprob ?? 0,
        speaker: token.speaker_id ?? null,
      });
    });
  }
  return words;
}

// Which chapter a time falls in (index into chapter starts), or null.
function chapterAt({
  chapterStarts,
  cs,
}: {
  chapterStarts: readonly number[];
  cs: number;
}): number | null {
  if (chapterStarts.length === 0) return null;
  let index = 0;
  for (let i = 0; i < chapterStarts.length; i++) {
    if ((chapterStarts[i] ?? 0) <= cs) index = i;
  }
  return index;
}

function mainSpeaker(words: readonly Word[]): string | null {
  const spoken = new Map<string, number>();
  for (const word of words) {
    if (word.speaker === null) continue;
    spoken.set(
      word.speaker,
      (spoken.get(word.speaker) ?? 0) + (word.end - word.start),
    );
  }
  let best: string | null = null;
  let bestCs = -1;
  for (const [speaker, cs] of spoken) {
    if (cs > bestCs) {
      best = speaker;
      bestCs = cs;
    }
  }
  return best;
}

const span = (words: readonly Word[]) =>
  words.length === 0 ? 0 : (words.at(-1)?.end ?? 0) - (words[0]?.start ?? 0);

export interface SegmentStep {
  state: SegmenterState;
  // Segments finished in this step, in order.
  segments: SegmentDraft[];
}

// Feed one slice of words. With `final`, everything left is flushed.
export function segmentWords({
  state,
  words,
  chapterStartsMs,
  final,
}: {
  state: SegmenterState;
  words: readonly Word[];
  chapterStartsMs: readonly number[];
  final: boolean;
}): SegmentStep {
  const chapterStarts = chapterStartsMs.map((ms) => Math.round(ms / 10));
  const out: SegmentDraft[] = [];
  let { nextIdx, held } = state;
  let current = [...state.current];
  let sentence = [...state.sentence];
  const chapterOf = (word: Word | undefined) =>
    word ? chapterAt({ chapterStarts, cs: word.start }) : null;

  const draft = (segmentWords: Word[]): SegmentDraft => ({
    idx: nextIdx++,
    start: segmentWords[0]?.start ?? 0,
    end: segmentWords.at(-1)?.end ?? 0,
    chapterIdx: chapterOf(segmentWords[0]),
    speaker: mainSpeaker(segmentWords),
    words: segmentWords,
  });
  const closeCurrent = () => {
    if (current.length === 0) return;
    if (held) out.push(held);
    held = draft(current);
    current = [];
  };
  const addSentence = (whole: Word[]) => {
    if (whole.length === 0) return;
    if (current.length > 0) {
      const crossesChapter = chapterOf(whole[0]) !== chapterOf(current[0]);
      const length = span(current);
      const combined = (whole.at(-1)?.end ?? 0) - (current[0]?.start ?? 0);
      if (
        crossesChapter ||
        length >= SEGMENT_TARGET_CS ||
        (length >= SEGMENT_MIN_CS && combined > SEGMENT_MAX_CS)
      ) {
        closeCurrent();
      }
    }
    current.push(...whole);
  };
  // A sentence that runs on without end punctuation is cut at its last
  // clause mark, or failing that where it stands.
  const splitRunaway = () => {
    let cut = -1;
    for (let i = sentence.length - 2; i > 0; i--) {
      if (CLAUSE_END.test(sentence[i]?.text ?? "")) {
        cut = i + 1;
        break;
      }
    }
    if (cut === -1) cut = sentence.length;
    addSentence(sentence.slice(0, cut));
    sentence = sentence.slice(cut);
  };

  for (const word of words) {
    const startsChapter =
      sentence.length > 0 && chapterOf(word) !== chapterOf(sentence[0]);
    if (startsChapter) {
      addSentence(sentence);
      sentence = [];
    }
    sentence.push(word);
    if (SENTENCE_END.test(word.text)) {
      addSentence(sentence);
      sentence = [];
    } else if (span(sentence) > RUNAWAY_SENTENCE_CS) {
      splitRunaway();
    }
  }

  if (final) {
    addSentence(sentence);
    sentence = [];
    const tail = current;
    current = [];
    if (tail.length > 0) {
      const mergeable =
        held !== null &&
        span(tail) < SHORT_TAIL_CS &&
        chapterOf(tail[0]) === held.chapterIdx;
      if (held && mergeable) {
        const words = [...held.words, ...tail];
        held = {
          ...held,
          end: tail.at(-1)?.end ?? held.end,
          speaker: mainSpeaker(words),
          words,
        };
      } else {
        if (held) out.push(held);
        held = draft(tail);
      }
    }
    if (held) out.push(held);
    held = null;
  }

  return { state: { nextIdx, sentence, current, held }, segments: out };
}

// What a segment row stores: the text (words joined by one space, so
// splitting it on whitespace gives exactly its words), each word's times
// relative to the segment start, and the words the model was unsure of.
export interface SegmentRecord {
  idx: number;
  startMs: number;
  endMs: number;
  chapterIdx: number | null;
  speaker: string | null;
  text: string;
  wordTimes: number[];
  uncertain: number[];
}

export function toRecord(segment: SegmentDraft): SegmentRecord {
  const wordTimes: number[] = [];
  const uncertain: number[] = [];
  segment.words.forEach((word, i) => {
    wordTimes.push(word.start - segment.start, word.end - segment.start);
    if (word.logprob < UNCERTAIN_LOGPROB) uncertain.push(i);
  });
  return {
    idx: segment.idx,
    startMs: segment.start * 10,
    endMs: segment.end * 10,
    chapterIdx: segment.chapterIdx,
    speaker: segment.speaker,
    text: segment.words.map((word) => word.text).join(" "),
    wordTimes,
    uncertain,
  };
}
