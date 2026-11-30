import type { PageReviewKind } from "@qiraa/shared";
import type { Tone } from "@/components/ui";

/** Pill / badge tone for a page's Opus review state. */
export const REVIEW_TONE: Record<PageReviewKind, Tone> = {
  in_review: "accent",
  pending: "neutral",
  reviewed: "ok",
  skipped: "neutral",
  failed: "danger",
};
