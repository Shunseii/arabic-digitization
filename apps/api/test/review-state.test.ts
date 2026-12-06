import { describe, expect, it } from "vitest";
import {
  type ReviewFields,
  reviewStateOf,
  type SegmentSummary,
  segmentReviewState,
} from "../../../packages/shared/src/index";

const NOW = Date.UTC(2026, 11, 6, 12);

const fields = (over: Partial<ReviewFields>): ReviewFields => ({
  review_queue: null,
  review_status: null,
  reviewed_at: null,
  review_words_added: null,
  review_words_removed: null,
  ...over,
});

const segment = (over: Partial<SegmentSummary>): SegmentSummary => ({
  id: "seg-1",
  idx: 2,
  start_ms: 125_000,
  end_ms: 203_000,
  chapter_idx: null,
  speaker: null,
  text: "نص",
  text_edited_at: null,
  review_status: null,
  reviewed_at: null,
  review_words_added: null,
  review_words_removed: null,
  review_cost_usd: null,
  updated_at: NOW,
  ...over,
});

describe("review badge", () => {
  it("reads an applied review without a time as reviewed, not failed", () => {
    const state = segmentReviewState({
      segment: segment({ review_status: "applied", text_edited_at: NOW }),
      queue: new Map(),
      now: NOW,
    });
    expect(state).toMatchObject({ kind: "reviewed", label: "Reviewed" });
  });

  it("keeps a reviewed then hand-edited segment reviewed", () => {
    const state = segmentReviewState({
      segment: segment({
        review_status: "applied",
        reviewed_at: NOW - 3_600_000,
        review_words_added: 1,
        review_words_removed: 1,
        text_edited_at: NOW,
      }),
      queue: new Map(),
      now: NOW,
    });
    expect(state?.kind).toBe("reviewed");
    expect(state?.detail).toContain("+1 −1 words");
  });

  it("reads a review skipped for a hand edit as not reviewed, like a page", () => {
    for (const noun of ["page", "segment"] as const) {
      expect(
        reviewStateOf({
          item: fields({ review_status: "skipped_hand_edited" }),
          now: NOW,
          noun,
        }),
      ).toEqual({
        kind: "skipped",
        label: "Not reviewed",
        detail: `Not reviewed: the ${noun} was edited by hand`,
      });
    }
  });

  it("still reports a real failure", () => {
    expect(
      reviewStateOf({
        item: fields({ review_status: "invalid_output" }),
        now: NOW,
        noun: "segment",
      })?.kind,
    ).toBe("failed");
  });

  it("shows nothing for a segment never reviewed", () => {
    expect(
      segmentReviewState({ segment: segment({}), queue: new Map(), now: NOW }),
    ).toBeNull();
  });
});
