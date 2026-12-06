// The review queues are read by instance id about ten times per batch (claim,
// read the claim, release, count). These plans prove each read goes through
// an index instead of scanning every waiting row.

import { describe, expect, it } from "vitest";
import { openTestDatabase } from "./support/fakes";

const db = openTestDatabase();

const plan = (sql: string, params: (string | number | null)[] = []) =>
  (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
      detail: string;
    }[]
  )
    .map((row) => row.detail)
    .join(" | ");

const QUERIES: { label: string; sql: string; params?: (string | number)[] }[] =
  [
    {
      label: "read a claim (pages)",
      sql: "SELECT file_id FROM review_queue WHERE instance_id = ? ORDER BY queued_at, file_id",
      params: ["i"],
    },
    {
      label: "read a claim (segments)",
      sql: "SELECT segment_id FROM segment_review_queue WHERE instance_id = ? ORDER BY queued_at, segment_id",
      params: ["i"],
    },
    {
      label: "claim the oldest waiting pages",
      sql: "SELECT file_id FROM review_queue WHERE instance_id IS NULL ORDER BY queued_at, file_id LIMIT 100",
    },
    {
      label: "claim the oldest waiting segments",
      sql: "SELECT segment_id FROM segment_review_queue WHERE instance_id IS NULL ORDER BY queued_at, segment_id LIMIT 300",
    },
    {
      label: "release a claim (pages)",
      sql: "UPDATE review_queue SET instance_id = NULL WHERE instance_id = ?",
      params: ["i"],
    },
    {
      label: "release a claim (segments)",
      sql: "DELETE FROM segment_review_queue WHERE instance_id = ?",
      params: ["i"],
    },
    {
      label: "count waiting",
      sql: "SELECT (SELECT COUNT(*) FROM review_queue WHERE instance_id IS NULL) + (SELECT COUNT(*) FROM segment_review_queue WHERE instance_id IS NULL) AS n",
    },
  ];

describe("review queue indexes", () => {
  for (const { label, sql, params } of QUERIES) {
    it(`${label} uses the instance index`, () => {
      const detail = plan(sql, params);
      expect(detail).toMatch(
        /USING (COVERING )?INDEX idx_(segment_)?review_queue_instance/,
      );
      expect(detail).not.toMatch(/TEMP B-TREE/);
    });
  }
});
