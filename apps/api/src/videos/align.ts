// Keeps a segment's word timings in step with its text. The invariant: the
// text split on whitespace has exactly as many words as there are timing
// pairs, and word i has pair i. A review or a hand edit changes the text; the
// timings are carried over by a word-level diff:
//   - an unchanged word keeps its timing,
//   - in a replaced run, words map one to one; a run that changed length
//     shares the old run's time span evenly,
//   - an inserted word gets a time between its neighbours,
//   - a deleted word's timing is dropped.

import { diffArrays } from "diff";

export const splitWords = (text: string): string[] => {
  const trimmed = text.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
};

// Flat [start0, end0, start1, end1, ...] in any unit, here centiseconds
// relative to the segment start (as stored).
export type WordTimes = number[];

export interface Realigned {
  times: WordTimes;
  // Old word index -> new word index, for words the diff kept unchanged.
  kept: Map<number, number>;
}

function spread({
  from,
  to,
  count,
}: {
  from: number;
  to: number;
  count: number;
}): WordTimes {
  const out: WordTimes = [];
  const width = Math.max(to - from, 0) / count;
  for (let i = 0; i < count; i++) {
    out.push(Math.round(from + width * i), Math.round(from + width * (i + 1)));
  }
  return out;
}

export function realignTimes({
  oldWords,
  oldTimes,
  newWords,
}: {
  oldWords: readonly string[];
  oldTimes: WordTimes;
  newWords: readonly string[];
}): Realigned {
  const times: WordTimes = [];
  const kept = new Map<number, number>();
  const startOf = (i: number) => oldTimes[2 * i] ?? 0;
  const endOf = (i: number) => oldTimes[2 * i + 1] ?? startOf(i);
  const lastEnd = oldWords.length > 0 ? endOf(oldWords.length - 1) : 0;

  const parts = diffArrays([...oldWords], [...newWords]);
  let oldIndex = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    if (!part) continue;
    const count = part.count ?? part.value.length;
    if (!part.added && !part.removed) {
      for (let i = 0; i < count; i++) {
        kept.set(oldIndex + i, times.length / 2);
        times.push(startOf(oldIndex + i), endOf(oldIndex + i));
      }
      oldIndex += count;
      continue;
    }
    if (part.removed) {
      const next = parts[p + 1];
      if (next?.added) {
        const added = next.count ?? next.value.length;
        if (added === count) {
          for (let i = 0; i < count; i++) {
            times.push(startOf(oldIndex + i), endOf(oldIndex + i));
          }
        } else {
          times.push(
            ...spread({
              from: startOf(oldIndex),
              to: endOf(oldIndex + count - 1),
              count: added,
            }),
          );
        }
        p++;
      }
      oldIndex += count;
      continue;
    }
    // A pure insertion: between the previous word's end and the next old
    // word's start.
    const from = times.length > 0 ? (times.at(-1) ?? 0) : startOf(0);
    const to = oldIndex < oldWords.length ? startOf(oldIndex) : lastEnd;
    times.push(...spread({ from, to: Math.max(from, to), count }));
  }
  return { times, kept };
}

// The uncertain-word indexes that still point at an unchanged word.
export function remapUncertain({
  uncertain,
  kept,
}: {
  uncertain: readonly number[];
  kept: Map<number, number>;
}): number[] {
  return uncertain.flatMap((i) => {
    const moved = kept.get(i);
    return moved === undefined ? [] : [moved];
  });
}

// Stored timings (relative centiseconds) as absolute milliseconds.
export const toAbsoluteMs = ({
  startMs,
  times,
}: {
  startMs: number;
  times: WordTimes;
}): number[] => times.map((cs) => startMs + cs * 10);

export const parseStoredTimes = (stored: string | null): WordTimes => {
  if (!stored) return [];
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((n): n is number => typeof n === "number")
    : [];
};

export const parseStoredIndexes = parseStoredTimes;
