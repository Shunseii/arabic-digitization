import {
  type FileStatus,
  STATUS_DELTA_WINDOW_MS,
  withReviewQueue,
} from "@qiraa/shared";
import { api } from "@/lib/api";
import { queryClient } from "@/lib/query";

// A slow write can commit with an older updated_at than one already seen, so
// each delta re-asks for the last minute rather than strictly after the newest.
const OVERLAP_MS = 60_000;

export const statusKey = (bookId: string) => ["status", bookId] as const;
export const recentKey = ["recent"] as const;

// Matches the server order: page_number IS NULL, page_number, order_hint.
const byPage = (a: FileStatus, b: FileStatus): number => {
  if ((a.page_number === null) !== (b.page_number === null)) {
    return a.page_number === null ? 1 : -1;
  }
  const page = (a.page_number ?? 0) - (b.page_number ?? 0);
  if (page !== 0) return page;
  return (a.order_hint ?? -Infinity) - (b.order_hint ?? -Infinity) || 0;
};

/**
 * A book's files. When the cache already holds them, fetches only files
 * changed since then and merges; falls back to a full fetch when the cache is
 * over a day old, or the merged count disagrees with the server's total
 * (files were deleted, or missed).
 */
export const loadStatus = async (bookId: string): Promise<FileStatus[]> => {
  const previous = queryClient.getQueryData<FileStatus[]>(statusKey(bookId));
  const full = async () => {
    const res = await api.status({ bookId });
    return withReviewQueue(res.files, res.review_queue);
  };
  if (!previous || previous.length === 0) return full();

  const newest = previous.reduce((max, f) => Math.max(max, f.updated_at), 0);
  // The server answers a since this old with every file anyway.
  if (newest < Date.now() - STATUS_DELTA_WINDOW_MS) return full();
  const delta = await api.status({
    bookId,
    since: Math.max(0, newest - OVERLAP_MS),
  });
  const byId = new Map(previous.map((f) => [f.file_id, f]));
  for (const f of delta.files) byId.set(f.file_id, f);
  if (byId.size !== delta.files_total) return full();
  // The queue list is always complete, so it applies to every cached page.
  return withReviewQueue([...byId.values()].sort(byPage), delta.review_queue);
};

/** Drops a deleted file from the cache, so the next refresh stays a delta. */
export const forgetFile = ({
  bookId,
  fileId,
}: {
  bookId: string;
  fileId: string;
}) =>
  queryClient.setQueryData<FileStatus[]>(statusKey(bookId), (files) =>
    files?.filter((f) => f.file_id !== fileId),
  );
