#!/usr/bin/env node
// One-time (idempotent) bootstrap of the `books` and `segments` indexes on a
// running Meilisearch instance: index settings + the Cloudflare Workers AI
// embedder for hybrid search. Re-run any time settings change (Meili applies them as async tasks).
//
// Run:
//   MEILI_URL=https://arabic-digitization-search.fly.dev \
//   MEILI_MASTER_KEY=... \
//   CF_ACCOUNT_ID=... \
//   CF_AI_TOKEN=...        # Cloudflare token with Workers AI: Read
//   node infra/meili/setup-index.mjs
//
// Notes:
// - charabia (Meili's tokenizer) normalizes Arabic itself (diacritics, tatweel,
//   alef folding) for the lexical half — no manual normalization needed.
// - The embedder calls Workers AI at index AND query time; embeddings live in
//   Meili's own vector store (arroy). No external vector DB.

const required = [
  "MEILI_URL",
  "MEILI_MASTER_KEY",
  "CF_ACCOUNT_ID",
  "CF_AI_TOKEN",
];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing env: ${missing.join(", ")}`);
  process.exit(1);
}

const MEILI_URL = process.env.MEILI_URL.replace(/\/$/, "");
const { MEILI_MASTER_KEY, CF_ACCOUNT_ID, CF_AI_TOKEN } = process.env;
const INDEX = "books";
const SEGMENT_INDEX = "segments";
const EMBEDDER = "cfbge";
const EMBED_DIMENSIONS = 1024; // @cf/baai/bge-m3

async function meili({ method, path, body }) {
  const res = await fetch(`${MEILI_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${MEILI_MASTER_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `${method} ${path} -> ${res.status}: ${JSON.stringify(json)}`,
    );
  }
  return json;
}

async function createIndex(uid) {
  // Ignore "index already exists".
  try {
    const task = await meili({
      method: "POST",
      path: "/indexes",
      body: { uid, primaryKey: "id" },
    });
    console.log(`create index ${uid}: task ${task.taskUid}`);
  } catch (err) {
    if (!String(err).includes("index_already_exists")) throw err;
    console.log(`index ${uid} already exists`);
  }
}

async function applySettings(uid, settings) {
  const task = await meili({
    method: "PATCH",
    path: `/indexes/${uid}/settings`,
    body: settings,
  });
  console.log(`settings ${uid}: task ${task.taskUid} enqueued`);
  console.log(
    `Watch: curl -H "Authorization: Bearer <key>" ${MEILI_URL}/tasks/${task.taskUid}`,
  );
}

async function main() {
  // Embedder: Cloudflare Workers AI bge-m3 over the REST source. Meili posts
  // {text:[...]} and reads vectors from response.result.data.
  const embedders = {
    [EMBEDDER]: {
      source: "rest",
      url: `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/baai/bge-m3`,
      apiKey: CF_AI_TOKEN,
      dimensions: EMBED_DIMENSIONS,
      request: { text: ["{{text}}", "{{..}}"] },
      response: { result: { data: ["{{embedding}}", "{{..}}"] } },
      documentTemplate: "{{doc.text}}",
    },
  };

  await createIndex(INDEX);
  await applySettings(INDEX, {
    searchableAttributes: ["text", "book_title", "work_name", "author"],
    filterableAttributes: [
      "book_id",
      "book_title",
      "work_id",
      "work_name",
      "author",
      "tags",
      "role",
      "page_number",
      "file_id",
    ],
    sortableAttributes: ["page_number"],
    // One page is indexed as several overlapping chunks (see api/src/lib/chunk.ts);
    // collapse them back to a single best hit per page. Also lets book_title
    // power the faceted book filter in the clients.
    distinctAttribute: "file_id",
    embedders,
  });

  // Lecture video transcript segments (api/src/videos/), kept apart so a
  // client that only knows pages never gets one. Same embedder and ranking.
  await createIndex(SEGMENT_INDEX);
  await applySettings(SEGMENT_INDEX, {
    searchableAttributes: ["text", "video_title", "work_name", "author"],
    filterableAttributes: [
      "video_id",
      "youtube_id",
      "segment_id",
      "work_id",
      "work_name",
      "author",
      "tags",
    ],
    sortableAttributes: ["start_ms"],
    distinctAttribute: "segment_id",
    embedders,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
