// Reads an ElevenLabs speech-to-text response stored raw in R2, a slice at a
// time. A 2-hour lecture is several MB of JSON, more than one 10 ms step can
// parse, so the words array is read in byte ranges: each range is scanned for
// complete word objects (braces, quotes and backslashes are ASCII, and UTF-8
// continuation bytes never are, so the scan works on bytes), and only those
// objects are decoded and parsed.

import { Buffer } from "node:buffer";

export interface TranscriptLayout {
  // Byte offset just past `"words":[`.
  wordsOffset: number;
  totalBytes: number;
  audioDurationSecs: number | null;
  transcriptionId: string | null;
  languageCode: string | null;
}

const WORDS_KEY = '"words":[';

function scalarAfter({
  buffer,
  key,
}: {
  buffer: Buffer;
  key: string;
}): string | null {
  const at = buffer.lastIndexOf(`"${key}":`);
  if (at === -1) return null;
  const tail = buffer
    .subarray(at + key.length + 3, at + key.length + 3 + 200)
    .toString("utf8");
  const match = /^\s*("(?:[^"\\]|\\.)*"|-?[\d.eE+-]+|null)/.exec(tail);
  if (!match?.[1] || match[1] === "null") return null;
  return match[1].startsWith('"') ? (JSON.parse(match[1]) as string) : match[1];
}

// Where the words array starts, and the small top-level fields, found with
// native byte searches (no parse). The top-level `text` comes before `words`
// and can't contain `"words":[` (a quote inside a JSON string is escaped);
// the scalars after the array are found from the end.
export function locateTranscript(bytes: Uint8Array): TranscriptLayout | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = buffer.indexOf(WORDS_KEY);
  if (at === -1) return null;
  const duration = scalarAfter({ buffer, key: "audio_duration_secs" });
  return {
    wordsOffset: at + WORDS_KEY.length,
    totalBytes: bytes.byteLength,
    audioDurationSecs: duration === null ? null : Number(duration),
    transcriptionId: scalarAfter({ buffer, key: "transcription_id" }),
    languageCode: scalarAfter({ buffer, key: "language_code" }),
  };
}

export interface RawWord {
  text: string;
  start: number;
  end: number;
  type: string;
  speaker_id?: string | null;
  logprob?: number | null;
}

export interface WordSlice {
  words: RawWord[];
  // Bytes of the slice consumed: the next slice starts this far on.
  consumed: number;
  // The words array closed inside this slice.
  ended: boolean;
}

const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const CLOSE_BRACKET = 0x5d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

// The complete word objects in a slice that starts between two objects of
// the words array (or right after its `[`). An object cut off by the end of
// the slice is left for the next one.
export function readWordSlice(slice: Uint8Array): WordSlice {
  let depth = 0;
  let inString = false;
  let firstStart = -1;
  let lastEnd = -1;
  let ended = false;
  for (let i = 0; i < slice.length; i++) {
    const byte = slice[i];
    if (inString) {
      if (byte === BACKSLASH) i++;
      else if (byte === QUOTE) inString = false;
      continue;
    }
    if (byte === QUOTE) inString = true;
    else if (byte === OPEN_BRACE) {
      if (depth === 0 && firstStart === -1) firstStart = i;
      depth++;
    } else if (byte === CLOSE_BRACE) {
      depth--;
      if (depth === 0) lastEnd = i;
    } else if (byte === CLOSE_BRACKET && depth === 0) {
      ended = true;
      break;
    }
  }
  if (firstStart === -1 || lastEnd === -1) {
    return { words: [], consumed: ended ? slice.length : 0, ended };
  }
  const objects = new TextDecoder().decode(
    slice.subarray(firstStart, lastEnd + 1),
  );
  const words = JSON.parse(`[${objects}]`) as RawWord[];
  return { words, consumed: lastEnd + 1, ended };
}
