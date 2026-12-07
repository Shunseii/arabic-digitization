// What the Opus review asks for a lecture video segment: a text-only
// correction of an automatic transcript (Opus can't hear the audio). The
// system prompt is the one tested on a real lecture (8 of 8 edits correct, no
// harakat added, nothing invented). The words the speech model was least
// sure of are passed as hints, and the neighbouring sentences as context.

import { REVIEW_MODEL } from "../lib/cost";
import type { ReviewEffort } from "./message";

// A segment is at most a few hundred words; the answer is the segment plus
// the review's thinking.
export const SEGMENT_REVIEW_MAX_TOKENS = 8000;
// The effort the correction was tested at.
export const SEGMENT_REVIEW_EFFORT: ReviewEffort = "medium";

export const SEGMENT_REVIEW_SYSTEM = `You correct automatic speech-to-text transcripts of Arabic lectures and talks (Islamic content, Modern Standard Arabic, sometimes dialect). You cannot hear the audio; you only have the transcript.

Fix only clear transcription errors:
- words that were misheard (a word that makes no sense in context where a similar-sounding word clearly fits),
- grammar slips that come from mishearing (wrong case ending in the spelling, e.g. a sound plural in the wrong case),
- quoted Qur'an or hadith whose wording was misheard.

Rules:
- Do not add harakat (no tashkeel at all). Keep the text unvowelled.
- Do not rephrase, summarise, reorder, or improve style. Do not correct the speaker's own wording or dialect when it is plausible speech.
- Keep punctuation and spacing as they are unless a fix requires a change.
- If unsure, leave the word as it is.

Answer with the whole corrected transcript and nothing else.`;

export function segmentReviewRequestParams({
  text,
  uncertainWords,
  videoTitle,
  chapterTitle,
  before,
  after,
}: {
  text: string;
  uncertainWords: readonly string[];
  videoTitle: string;
  chapterTitle: string | null;
  before: string | null;
  after: string | null;
}) {
  const lines = [
    `Lecture: ${videoTitle}`,
    ...(chapterTitle ? [`Section: ${chapterTitle}`] : []),
    "",
  ];
  if (uncertainWords.length > 0) {
    lines.push(
      "Words the speech-to-text model was least sure of (check these first; most are probably fine):",
      uncertainWords.join("، "),
      "",
    );
  }
  if (before || after) {
    lines.push(
      "The transcript is one passage of a longer lecture. The text around it is for context only; do not output or correct it.",
    );
    if (before) lines.push(`<before>\n${before}\n</before>`);
    if (after) lines.push(`<after>\n${after}\n</after>`);
    lines.push("");
  }
  lines.push(`<transcript>\n${text}\n</transcript>`);
  return {
    model: REVIEW_MODEL,
    max_tokens: SEGMENT_REVIEW_MAX_TOKENS,
    thinking: { type: "adaptive" },
    output_config: { effort: SEGMENT_REVIEW_EFFORT },
    system: SEGMENT_REVIEW_SYSTEM,
    messages: [{ role: "user", content: lines.join("\n") }],
  };
}

const SENTENCE_END = /[.?!؟…]["'”’»)\]]*$/;
const CONTEXT_MAX_WORDS = 40;

// Characters read from the end of a passage for its last sentence: enough
// for CONTEXT_MAX_WORDS words, so a long passage isn't split whole.
const TAIL_CHARS = 1_000;

const wordsOf = (text: string) => text.trim().split(/\s+/).filter(Boolean);

// The passage's last words, at least CONTEXT_MAX_WORDS + 1 of them when it
// has that many (the extra one shows whether the first starts a sentence).
function tailWords(text: string): string[] {
  if (text.length > TAIL_CHARS) {
    // The cut may land inside a word, so the tail's first word is dropped.
    const tail = wordsOf(text.slice(-TAIL_CHARS)).slice(1);
    if (tail.length > CONTEXT_MAX_WORDS) return tail;
  }
  return wordsOf(text);
}

// The last sentence of a passage (at most 40 words), for context before a
// segment.
export function lastSentence(text: string): string {
  const words = tailWords(text);
  let start = words.length - 1;
  while (start > 0 && !SENTENCE_END.test(words[start - 1] ?? "")) start--;
  return words
    .slice(Math.max(start, words.length - CONTEXT_MAX_WORDS))
    .join(" ");
}

// The first sentence of a passage (at most 40 words), for context after it.
export function firstSentence(text: string): string {
  const words: string[] = [];
  for (const [word] of text.matchAll(/\S+/g)) {
    words.push(word);
    if (SENTENCE_END.test(word) || words.length === CONTEXT_MAX_WORDS) break;
  }
  return words.join(" ");
}
