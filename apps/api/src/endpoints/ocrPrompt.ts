import { Effect, Schema } from "effect";
import { HttpApiEndpoint, OpenApi } from "effect/http-api";
import type { EndpointHandler } from "../http/context";
import { respond } from "../http/respond";
import { BOOK_NOTES_HEADING, SYSTEM_PROMPT } from "../ocr";

// The global OCR rules every page is transcribed with, read-only. A book's own
// ocr_instructions are appended under book_notes_heading, so a client can show
// or reason about the whole prompt a page gets.
export const OcrPrompt = HttpApiEndpoint.get("ocrPrompt", "/api/ocr/prompt", {
  success: Schema.Struct({
    success: Schema.Boolean,
    system_prompt: Schema.String,
    book_notes_heading: Schema.String,
  }),
}).annotate(OpenApi.Summary, "Read the global OCR prompt");

export const ocrPrompt: EndpointHandler<typeof OcrPrompt> = () =>
  Effect.succeed(
    respond({
      endpoint: OcrPrompt,
      body: {
        success: true,
        system_prompt: SYSTEM_PROMPT,
        book_notes_heading: BOOK_NOTES_HEADING,
      },
    }),
  );
