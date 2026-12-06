import { formatTimestamp, type Video, type VideoStatus } from "@qiraa/shared";
import type { Tone } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/errors";

export const VIDEO_STATUS_TONE: Record<VideoStatus, Tone> = {
  transcribing: "accent",
  processing: "accent",
  done: "ok",
  failed: "danger",
};

/** "1:02:03 · 8 segments" for a finished video, the length alone otherwise. */
export const videoMeta = (video: Video): string => {
  const length = formatTimestamp(video.duration_ms);
  if (video.status !== "done") return length;
  return `${length} · ${video.segment_count} ${video.segment_count === 1 ? "segment" : "segments"}`;
};

/**
 * The API's own sentence for a refused link (404: no public video, private or
 * removed; 422: not YouTube, a live stream, too long), which says more than
 * the generic error text.
 */
export const videoErrorMessage = (error: unknown): string => {
  if (
    error instanceof ApiError &&
    (error.status === 404 || error.status === 422)
  ) {
    try {
      const body = JSON.parse(error.message) as { error?: unknown };
      if (typeof body.error === "string") return body.error;
    } catch {
      return errorMessage(error);
    }
  }
  return errorMessage(error);
};
