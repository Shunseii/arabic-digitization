// The two outside services a lecture video needs: YouTube's Data API for its
// metadata, and ElevenLabs Scribe for the transcript. ElevenLabs fetches the
// audio from YouTube itself (source_url); nothing is downloaded here.

import { Effect, Option, Schema } from "effect";
import { BadResponse, NetworkError, type Provider } from "../effect/errors";
import {
  httpFailure,
  parseRetryAfter,
  type TransportError,
} from "../effect/services";

const USER_AGENT = "arabic-digitization-worker";
const ERROR_BODY_MAX = 1000;
const NO_USAGE = { inputTokens: null, outputTokens: null };

const describe = (cause: unknown) =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);

function send({
  provider,
  url,
  init,
}: {
  provider: Provider;
  url: string;
  init: RequestInit;
}): Effect.Effect<Response, TransportError> {
  return Effect.gen(function* () {
    const res = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(url, {
          ...init,
          headers: { ...init.headers, "user-agent": USER_AGENT },
          signal,
        }),
      catch: (cause) => new NetworkError({ provider, detail: describe(cause) }),
    });
    if (res.ok) return res;
    const text = yield* Effect.tryPromise({
      try: () => res.text(),
      catch: (cause) => new NetworkError({ provider, detail: describe(cause) }),
    });
    return yield* httpFailure({
      provider,
      status: res.status,
      detail: text.slice(0, ERROR_BODY_MAX),
      retryAfterSeconds: parseRetryAfter(res.headers.get("retry-after")),
    });
  });
}

export interface YoutubeVideo {
  youtubeId: string;
  title: string;
  channel: string | null;
  description: string;
  // ISO 8601 (PT1H2M3S); P0D for a live stream.
  duration: string;
  publishedAt: number | null;
  // none | live | upcoming
  liveBroadcastContent: string;
}

const VideoItem = Schema.Struct({
  id: Schema.String,
  snippet: Schema.Struct({
    title: Schema.String,
    channelTitle: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
    publishedAt: Schema.optional(Schema.String),
    liveBroadcastContent: Schema.optional(Schema.String),
  }),
  contentDetails: Schema.Struct({ duration: Schema.String }),
});
const VideoList = Schema.Struct({ items: Schema.Array(VideoItem) });
const decodeVideoList = Schema.decodeUnknownOption(VideoList);

// videos.list reply -> the video, or null when YouTube returns no item
// (deleted, private or a wrong id).
export function readYoutubeVideo(raw: unknown): YoutubeVideo | null | "bad" {
  const list = Option.getOrNull(decodeVideoList(raw));
  if (!list) return "bad";
  const item = list.items[0];
  if (!item) return null;
  const published = item.snippet.publishedAt
    ? Date.parse(item.snippet.publishedAt)
    : Number.NaN;
  return {
    youtubeId: item.id,
    title: item.snippet.title,
    channel: item.snippet.channelTitle ?? null,
    description: item.snippet.description ?? "",
    duration: item.contentDetails.duration,
    publishedAt: Number.isNaN(published) ? null : published,
    liveBroadcastContent: item.snippet.liveBroadcastContent ?? "none",
  };
}

export interface VideoSourcesShape {
  readonly youtubeVideo: (
    youtubeId: string,
  ) => Effect.Effect<YoutubeVideo | null, TransportError>;
  // The raw speech-to-text response (JSON bytes), unparsed: a long lecture's
  // is several MB.
  readonly transcribe: (request: {
    sourceUrl: string;
  }) => Effect.Effect<Uint8Array, TransportError>;
}

export const ELEVENLABS_MODEL = "scribe_v2";

const base = (url: string) => url.replace(/\/$/, "");

export function makeVideoSources(env: Env): VideoSourcesShape {
  return {
    youtubeVideo: (youtubeId) => {
      const query = new URLSearchParams({
        part: "snippet,contentDetails",
        id: youtubeId,
        key: env.YOUTUBE_API_KEY,
      });
      return send({
        provider: "youtube",
        url: `${base(env.YOUTUBE_API_URL)}/videos?${query}`,
        init: { headers: { accept: "application/json" } },
      }).pipe(
        Effect.flatMap((res) =>
          Effect.tryPromise({
            try: (): Promise<unknown> => res.json(),
            catch: () =>
              new BadResponse({
                provider: "youtube",
                detail: "videos.list body was not JSON",
                usage: NO_USAGE,
              }),
          }),
        ),
        Effect.flatMap((raw) => {
          const video = readYoutubeVideo(raw);
          return video === "bad"
            ? Effect.fail(
                new BadResponse({
                  provider: "youtube",
                  detail: "unexpected videos.list body",
                  usage: NO_USAGE,
                }),
              )
            : Effect.succeed(video);
        }),
      );
    },
    // Synchronous: the reply is the transcript. A long lecture takes minutes
    // (about 35x realtime); the Workflow step that calls this has a long
    // timeout and waiting on the network costs no CPU.
    transcribe: ({ sourceUrl }) => {
      const form = new FormData();
      form.set("model_id", ELEVENLABS_MODEL);
      form.set("source_url", sourceUrl);
      form.set("language_code", "ara");
      form.set("diarize", "true");
      form.set("timestamps_granularity", "word");
      form.set("tag_audio_events", "false");
      return send({
        provider: "elevenlabs",
        url: `${base(env.ELEVENLABS_API_URL)}/v1/speech-to-text`,
        init: {
          method: "POST",
          headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
          body: form,
        },
      }).pipe(
        Effect.flatMap((res) =>
          Effect.tryPromise({
            try: async () => new Uint8Array(await res.arrayBuffer()),
            catch: (cause) =>
              new NetworkError({
                provider: "elevenlabs",
                detail: describe(cause),
              }),
          }),
        ),
      );
    },
  };
}
