// The Opus review of one Message Batch, as a Cloudflare Workflow. The cron
// (review/cron.ts) starts an instance when pages are waiting; the instance:
//
//   select       claim up to 100 waiting pages and 300 lecture video
//                segments, open the review_batches row
//   prepare-N    build their requests into R2, 25 pages (then 100 segments)
//                per step
//   submit       create the batch and put its id on the row (stage
//                'processing'); a retry adopts a batch an earlier attempt
//                created instead of creating another
//   wait-N/check-N  sleep, then read the batch status (review/poll.ts: every
//                minute for the first hour, every 10 minutes to 3 hours, then
//                hourly), until the batch has ended (stage 'ingesting') or 26
//                hours have passed
//   results      copy the results JSONL into R2, unparsed
//   release      take the pages off the review queue
//   plan         what to apply for each page and segment (no queue message:
//                each would cost 3 of the Free plan's 10,000 daily queue
//                operations)
//   apply-N      apply 8 pages or 4 segments (review/apply.ts,
//                applySegment.ts); a chunk that keeps failing is recorded as
//                given up (give-up-N), never sent for review again
//   finalize     stage 'applying' (or 'timed_out')
//
// Each step gets its own CPU budget, sleeps cost nothing, and anything that
// must outlive the instance (kept 3 days on the Free plan) is in D1 or R2.
// The row's stage is what GET /api/jobs shows; the instance status only says
// whether the instance is still alive.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { Cause, Effect, Exit, type Layer } from "effect";
import { type AppServices, liveLayer } from "../effect/services";
import { retryTransient, type StepError, stepFailureKind } from "./failures";
import { pollUntilEnded, workflowSteps } from "./poll";
import {
  abandonForeignBatch,
  applyChunk,
  applyChunks,
  type BatchCheck,
  checkBatch,
  claimItems,
  endBatch,
  finalizeBatch,
  normalizeClaimed,
  PREPARE_CHUNK_PAGES,
  PREPARE_CHUNK_SEGMENTS,
  planApplies,
  preparePart,
  prepareSegmentPart,
  recordUnapplied,
  releaseClaims,
  storeResults,
  submitBatch,
} from "./steps";

// A retried submit first looks for the batch an earlier attempt may have
// created (steps.ts submitBatch), so retries don't submit the pages twice.
const SUBMIT_RETRIES = {
  retries: { limit: 4, delay: "1 minute", backoff: "exponential" },
} as const;

// A chunk that fails is retried a few times (D1 or R2 unreachable), then
// given up so the rest of the batch still applies.
const APPLY_RETRIES = {
  retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
} as const;

export interface ReviewParams {
  // Why the instance was started (logged only).
  reason: "cron" | "manual";
}

export interface ReviewSummary {
  pages: number;
  batchId: string | null;
  ended: boolean;
  applied: number;
}

// What a step throws for the Workflow: a retryable failure as a plain Error
// (the Workflow retries the step), a terminal one as NonRetryableError (the
// instance fails at once and its pages are released). A defect is a bug and
// is thrown as it is.
function toWorkflowError(failure: unknown): unknown {
  switch (stepFailureKind(failure)) {
    case "retryable":
      return new Error(describe(failure));
    case "terminal":
      return new NonRetryableError(
        describe(failure),
        (failure as StepError)._tag,
      );
    case "defect":
      return failure;
  }
}

// Run one step's program: transient failures are retried briefly in place
// (unless `retryInStep` is off, for a call so long that the Workflow's own
// step retry should take over), then whatever is left is classified for the
// Workflow.
export async function runIn<A, E extends StepError>({
  layer,
  program,
  retryInStep = true,
}: {
  layer: Layer.Layer<AppServices>;
  program: Effect.Effect<A, E, AppServices>;
  retryInStep?: boolean;
}): Promise<A> {
  const exit = await Effect.runPromiseExit(
    (retryInStep ? retryTransient({ effect: program }) : program).pipe(
      Effect.provide(layer),
    ),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  throw toWorkflowError(Cause.squash(exit.cause));
}

export const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

export class ReviewWorkflow extends WorkflowEntrypoint<Env, ReviewParams> {
  async run(
    event: Readonly<WorkflowEvent<ReviewParams>>,
    step: WorkflowStep,
  ): Promise<ReviewSummary> {
    const layer = liveLayer(this.env);
    const instanceId = event.instanceId;
    const run = <A, E extends StepError>(
      program: Effect.Effect<A, E, AppServices>,
    ) => runIn({ layer, program });

    try {
      const { fileIds, segmentIds } = normalizeClaimed(
        await step.do("select", () => run(claimItems(instanceId))),
      );
      let pages = 0;
      let segments = 0;
      const pageParts = Math.ceil(fileIds.length / PREPARE_CHUNK_PAGES);
      for (let index = 0; index < pageParts; index++) {
        const chunk = fileIds.slice(
          index * PREPARE_CHUNK_PAGES,
          (index + 1) * PREPARE_CHUNK_PAGES,
        );
        const prepared = await step.do(`prepare-${index}`, () =>
          run(preparePart({ instanceId, index, fileIds: chunk })),
        );
        pages += prepared.pages;
      }
      // Lecture video segments follow the pages, in parts numbered on.
      const segmentParts = Math.ceil(
        segmentIds.length / PREPARE_CHUNK_SEGMENTS,
      );
      for (let chunkIndex = 0; chunkIndex < segmentParts; chunkIndex++) {
        const index = pageParts + chunkIndex;
        const chunk = segmentIds.slice(
          chunkIndex * PREPARE_CHUNK_SEGMENTS,
          (chunkIndex + 1) * PREPARE_CHUNK_SEGMENTS,
        );
        const prepared = await step.do(`prepare-${index}`, () =>
          run(prepareSegmentPart({ instanceId, index, segmentIds: chunk })),
        );
        segments += prepared.segments ?? 0;
      }
      const parts = pageParts + segmentParts;
      if (pages + segments === 0) {
        if (fileIds.length + segmentIds.length > 0) {
          await step.do("release", () =>
            run(
              releaseClaims({ instanceId, retry: false }).pipe(
                Effect.andThen(endBatch({ instanceId, stage: "empty" })),
              ),
            ),
          );
        }
        return { pages: 0, batchId: null, ended: false, applied: 0 };
      }

      const { batchId, submittedAt } = await step.do(
        "submit",
        SUBMIT_RETRIES,
        () => run(submitBatch({ instanceId, parts, pages, segments })),
      );

      const { last: check, checks } = await pollUntilEnded<BatchCheck>({
        step: { sleep: (name, durationMs) => step.sleep(name, durationMs) },
        submittedAt,
        check: ({ index, previous }) =>
          step.do(`check-${index}`, () =>
            run(
              checkBatch({
                instanceId,
                batchId,
                previous: previous?.counts ?? null,
              }),
            ),
          ),
      });
      if (!check?.ended) {
        await step.do("release", () =>
          run(
            releaseClaims({ instanceId, retry: true }).pipe(
              Effect.andThen(
                finalizeBatch({
                  instanceId,
                  ended: false,
                  resultsKey: null,
                  checks,
                  steps: workflowSteps({ parts, checks, ended: false }),
                }),
              ),
            ),
          ),
        );
        return { pages, batchId, ended: false, applied: 0 };
      }

      const results = await step.do("results", () =>
        run(storeResults({ instanceId, batchId, parts })),
      );
      if (!results.own) {
        // A retried submit adopted a batch that isn't ours: apply nothing,
        // and give the pages back untouched (no try counted).
        await step.do("release", () => run(abandonForeignBatch(instanceId)));
        return { pages, batchId, ended: true, applied: 0 };
      }
      await step.do("release", () =>
        run(releaseClaims({ instanceId, retry: false })),
      );
      // Claims are gone by now, so nothing below can send an item to
      // Anthropic again: a chunk that keeps failing is recorded as given up.
      const plan = await step.do("plan", () =>
        run(planApplies({ instanceId, batchId, parts })),
      );
      const chunks = applyChunks(plan);
      let applied = 0;
      for (const [index, chunk] of chunks.entries()) {
        try {
          applied += await step.do(`apply-${index}`, APPLY_RETRIES, () =>
            run(applyChunk(chunk)),
          );
        } catch (error) {
          await step.do(`give-up-${index}`, () =>
            run(recordUnapplied({ messages: chunk, error: describe(error) })),
          );
        }
      }
      await step.do("finalize", () =>
        run(
          finalizeBatch({
            instanceId,
            ended: true,
            resultsKey: results.key,
            checks,
            steps: workflowSteps({
              parts,
              checks,
              ended: true,
              applySteps: chunks.length,
            }),
          }),
        ),
      );
      return { pages, batchId, ended: true, applied };
    } catch (error) {
      // A step that ran out of retries: put the pages back so the next run
      // can claim them, mark the batch failed, then fail the instance so the
      // error is visible.
      await step.do("release-after-error", () =>
        run(
          releaseClaims({ instanceId, retry: true }).pipe(
            Effect.andThen(
              endBatch({ instanceId, stage: "failed", error: describe(error) }),
            ),
          ),
        ),
      );
      throw error;
    }
  }
}
