// A segment's text replaced (by a hand edit or the Opus review): the new
// text normalised to single spaces, its word timings carried over from the
// old words, and the uncertain-word flags kept on unchanged words only.

import {
  parseStoredIndexes,
  parseStoredTimes,
  realignTimes,
  remapUncertain,
  splitWords,
} from "./align";

export interface StoredSegmentText {
  text: string;
  word_times: string;
  uncertain: string | null;
}

export interface NextSegmentText {
  text: string;
  wordTimes: string;
  uncertain: string | null;
  words: number;
}

export function nextSegmentText({
  current,
  text,
}: {
  current: StoredSegmentText;
  text: string;
}): NextSegmentText {
  const newWords = splitWords(text);
  const { times, kept } = realignTimes({
    oldWords: splitWords(current.text),
    oldTimes: parseStoredTimes(current.word_times),
    newWords,
  });
  const uncertain = remapUncertain({
    uncertain: parseStoredIndexes(current.uncertain),
    kept,
  });
  return {
    text: newWords.join(" "),
    wordTimes: JSON.stringify(times),
    uncertain: uncertain.length > 0 ? JSON.stringify(uncertain) : null,
    words: newWords.length,
  };
}

// Harakat (fathatan through sukun, plus the superscript alif).
const HARAKA = /[ً-ْٰ]/g;
export const countHarakat = (text: string) => text.match(HARAKA)?.length ?? 0;
