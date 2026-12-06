// YouTube links and metadata: the video id from a pasted URL, the ISO 8601
// duration, and chapters parsed from the description (the Data API doesn't
// expose YouTube's own chapters).

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);
const PATH_PREFIXES = ["shorts", "live", "embed", "v", "e"];

// The 11-character video id of a YouTube link, or null when the text isn't
// one. A bare id is accepted too.
export function parseYoutubeId(input: string): string | null {
  const text = input.trim();
  if (VIDEO_ID.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  let candidate: string | null | undefined = null;
  if (host === "youtu.be") {
    candidate = segments[0];
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (segments[0] === "watch") candidate = url.searchParams.get("v");
    else if (segments[0] && PATH_PREFIXES.includes(segments[0])) {
      candidate = segments[1];
    }
  }
  return candidate && VIDEO_ID.test(candidate) ? candidate : null;
}

export const watchUrl = (youtubeId: string) =>
  `https://www.youtube.com/watch?v=${youtubeId}`;

// A link that opens the video at a time (whole seconds).
export const timestampUrl = ({
  youtubeId,
  ms,
}: {
  youtubeId: string;
  ms: number;
}) => `https://youtu.be/${youtubeId}?t=${Math.floor(ms / 1000)}`;

const ISO_DURATION =
  /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

// PT1H2M3S -> 3,723,000 ms. Null for anything else (P0D is a live stream).
export function parseIsoDuration(value: string): number | null {
  const match = ISO_DURATION.exec(value);
  if (!match || value === "P" || value.endsWith("T")) return null;
  const [, days, hours, minutes, seconds] = match;
  const total =
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return Math.round(total * 1000);
}

export interface Chapter {
  start_ms: number;
  title: string;
}

const TIMESTAMP =
  /(?:^|\s|\()(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?=$|[\s)\]\-–—:.،,|])/;
const MIN_CHAPTERS = 3;
const MIN_CHAPTER_MS = 10_000;

const toDigits = (text: string) =>
  text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

// Chapters as YouTube reads them from a description: lines with a timestamp,
// the first at 0:00, at least three, ascending, each at least 10 s long.
// Anything else is no chapters (null).
export function parseChapters({
  description,
  durationMs,
}: {
  description: string;
  durationMs: number;
}): Chapter[] | null {
  const chapters: Chapter[] = [];
  for (const rawLine of description.split(/\r?\n/)) {
    const line = toDigits(rawLine);
    const match = TIMESTAMP.exec(line);
    if (!match) continue;
    const [whole, hours, minutes, seconds] = match;
    if (Number(seconds) >= 60 || (hours !== undefined && Number(minutes) >= 60))
      continue;
    const startMs =
      (Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds)) *
      1000;
    const title = (
      rawLine.slice(0, match.index) + rawLine.slice(match.index + whole.length)
    )
      .replace(/^[\s\-–—:.|)\]]+|[\s\-–—:.|([]+$/g, "")
      .trim();
    chapters.push({ start_ms: startMs, title });
  }
  if (chapters.length < MIN_CHAPTERS || chapters[0]?.start_ms !== 0) {
    return null;
  }
  for (let i = 1; i < chapters.length; i++) {
    const gap = (chapters[i]?.start_ms ?? 0) - (chapters[i - 1]?.start_ms ?? 0);
    if (gap < MIN_CHAPTER_MS) return null;
  }
  const last = chapters.at(-1);
  if (last && durationMs > 0 && durationMs - last.start_ms < MIN_CHAPTER_MS) {
    return null;
  }
  return chapters;
}
