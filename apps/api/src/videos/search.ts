// Segment chunks for Meilisearch, built from D1 (a segment's text lives in
// its row, so no R2 read is needed).

import { Effect } from "effect";
import type { StorageError } from "../effect/errors";
import { Database, statement } from "../effect/services";
import { buildSegmentDocs, type SegmentDoc } from "../lib/meili";

interface SegmentSearchRow {
  segment_id: string;
  segment_idx: number;
  start_ms: number;
  text: string;
  video_id: string;
  youtube_id: string;
  video_title: string;
  work_id: string | null;
  work_name: string | null;
  author: string | null;
}

const SELECT = `SELECT s.id AS segment_id, s.idx AS segment_idx, s.start_ms, s.text,
                       v.id AS video_id, v.youtube_id, v.title AS video_title,
                       v.work_id, w.name AS work_name, w.author
                  FROM video_segments s
                  JOIN videos v ON v.id = s.video_id
                  LEFT JOIN works w ON w.id = v.work_id`;

export type SegmentSelection =
  | { videoId: string; fromIdx: number; limit: number }
  | { segmentIds: readonly string[] };

// The chunk documents of the selected segments, in transcript order, with
// the work's fields and tags copied on (as page chunks have them).
export function segmentDocs(
  selection: SegmentSelection,
): Effect.Effect<SegmentDoc[], StorageError, Database> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const query =
      "segmentIds" in selection
        ? statement(
            `${SELECT} WHERE s.id IN (${selection.segmentIds.map(() => "?").join(", ")})`,
            [...selection.segmentIds],
          )
        : statement(
            `${SELECT} WHERE s.video_id = ? AND s.idx >= ? ORDER BY s.idx LIMIT ?`,
            [selection.videoId, selection.fromIdx, selection.limit],
          );
    const rows =
      "segmentIds" in selection && selection.segmentIds.length === 0
        ? []
        : yield* db.all<SegmentSearchRow>(query);
    const workIds = [
      ...new Set(rows.flatMap((row) => (row.work_id ? [row.work_id] : []))),
    ];
    const tags = new Map<string, string[]>();
    if (workIds.length > 0) {
      const tagRows = yield* db.all<{ work_id: string; name: string }>(
        statement(
          `SELECT wt.work_id, t.name FROM work_tags wt JOIN tags t ON t.id = wt.tag_id
            WHERE wt.work_id IN (${workIds.map(() => "?").join(", ")})`,
          workIds,
        ),
      );
      for (const row of tagRows) {
        tags.set(row.work_id, [...(tags.get(row.work_id) ?? []), row.name]);
      }
    }
    return rows.flatMap((row) =>
      buildSegmentDocs({
        ...row,
        tags: row.work_id ? (tags.get(row.work_id) ?? []) : [],
      }),
    );
  });
}
