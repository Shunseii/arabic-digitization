// Ingest of one lecture video, as a Cloudflare Workflow (one instance per
// video, started by POST /api/videos or .../retry). The steps are in
// videos/ingest.ts; each has its own 10 ms CPU budget on the Free plan, and
// waiting on ElevenLabs costs none.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Effect } from "effect";
import { type AppServices, liveLayer } from "../effect/services";
import type { StepError } from "../review/failures";
import { describe, runIn } from "../review/workflow";
import {
  failVideo,
  finishVideo,
  indexSegmentsFrom,
  type SegmentedSlice,
  segmentSlice,
  transcribeVideo,
} from "./ingest";
import { initialSegmenterState } from "./segment";

export interface VideoIngestParams {
  videoId: string;
}

export interface VideoIngestSummary {
  segments: number;
  words: number;
  gone: boolean;
}

// The transcription is one synchronous call: about 35x realtime, so a 4-hour
// lecture waits ~7 minutes. Workflow steps have no wall-clock limit; the
// timeout is per attempt. A failed or timed-out call is retried by the
// Workflow (a 4xx such as an unavailable video is not).
const TRANSCRIBE_STEP = {
  retries: { limit: 2, delay: "2 minutes", backoff: "exponential" },
  timeout: "30 minutes",
} as const;

// One instance per run: adding the video, then each retry.
export const videoInstanceId = ({
  videoId,
  at,
}: {
  videoId: string;
  at: number;
}) => `video-${videoId}-${at}`;

export class VideoIngestWorkflow extends WorkflowEntrypoint<
  Env,
  VideoIngestParams
> {
  async run(
    event: Readonly<WorkflowEvent<VideoIngestParams>>,
    step: WorkflowStep,
  ): Promise<VideoIngestSummary> {
    const layer = liveLayer(this.env);
    const { videoId } = event.payload;
    const run = <A, E extends StepError>(
      program: Effect.Effect<A, E, AppServices>,
      retryInStep = true,
    ) => runIn({ layer, program, retryInStep });

    try {
      const transcribed = await step.do("transcribe", TRANSCRIBE_STEP, () =>
        run(transcribeVideo(videoId), false),
      );
      if (!transcribed) return { segments: 0, words: 0, gone: true };

      let slice: SegmentedSlice = {
        offset: transcribed.wordsOffset,
        state: initialSegmenterState(),
        done: false,
        segments: 0,
        words: 0,
      };
      let segments = 0;
      let words = 0;
      for (let index = 0; !slice.done; index++) {
        const previous = slice;
        slice = await step.do(`segment-${index}`, () =>
          run(
            segmentSlice({
              videoId,
              offset: previous.offset,
              totalBytes: transcribed.totalBytes,
              state: previous.state,
              chapterStartsMs: transcribed.chapterStartsMs,
            }),
          ),
        );
        segments += slice.segments;
        words += slice.words;
      }

      let fromIdx: number | null = 0;
      for (let index = 0; fromIdx !== null; index++) {
        const from: number = fromIdx;
        fromIdx = await step.do(`index-${index}`, () =>
          run(indexSegmentsFrom({ videoId, fromIdx: from })),
        );
      }

      await step.do("finish", () =>
        run(finishVideo({ videoId, segments, words })),
      );
      return { segments, words, gone: false };
    } catch (error) {
      await step.do("fail", () =>
        run(failVideo({ videoId, error: describe(error) })),
      );
      throw error;
    }
  }
}
