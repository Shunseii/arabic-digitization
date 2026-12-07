import {
  formatTimestamp,
  type SegmentSummary,
  segmentReviewState,
  usd4,
  VIDEO_STATUS_LABEL,
  type VideoDetail,
  videoCost,
  videoCostDetail,
  youtubeAt,
} from "@qiraa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  CloudOff,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  RotateCw,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ReviewIcon, useNotice } from "@/components/page-review";
import {
  Button,
  cx,
  Dialog,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  IconButton,
  Notice,
  PageHeader,
  RefreshControl,
  Segmented,
  Skeleton,
  StatusPill,
} from "@/components/ui";
import { api } from "@/lib/api";
import { useConfigState } from "@/lib/config-context";
import { errorMessage } from "@/lib/errors";
import { plural } from "@/lib/format";
import { REVIEW_TONE } from "@/lib/review-state";
import { VIDEO_STATUS_TONE, videoMeta } from "@/lib/videos";

const SegmentRow = ({
  segment,
  youtubeId,
  queue,
  focused,
  rowRef,
}: {
  segment: SegmentSummary;
  youtubeId: string;
  queue: ReadonlyMap<string, boolean>;
  focused: boolean;
  rowRef?: (el: HTMLDivElement | null) => void;
}) => {
  const review = segmentReviewState({ segment, queue, now: Date.now() });
  return (
    <div
      ref={rowRef}
      className={cx(
        "flex items-start gap-6 rounded-md px-4 py-3",
        focused && "bg-accent-soft",
      )}
    >
      <div className="flex w-24 shrink-0 flex-col items-start gap-2 pt-1">
        <a
          href={youtubeAt({ youtubeId, ms: segment.start_ms })}
          target="_blank"
          rel="noreferrer"
          title="Open on YouTube at this moment"
          className="flex items-center gap-1 text-small font-semibold tabular-nums text-accent hover:underline"
        >
          {formatTimestamp(segment.start_ms)}
          <ExternalLink size={12} />
        </a>
        {review && (
          <span title={review.detail}>
            <StatusPill tone={REVIEW_TONE[review.kind]}>
              {review.label}
            </StatusPill>
          </span>
        )}
        {segment.text_edited_at !== null && (
          <span className="text-xs text-ink-3">Edited by hand</span>
        )}
        {segment.review_cost_usd !== null && (
          <span
            title="What this segment's reviews cost"
            className="text-xs tabular-nums text-ink-3"
          >
            {usd4(segment.review_cost_usd)}
          </span>
        )}
      </div>
      <p
        dir="rtl"
        className="min-w-0 flex-1 font-ar text-section leading-loose text-ink"
      >
        {segment.text}
      </p>
    </div>
  );
};

/** Segments under their chapter titles (YouTube's chapters, when it has them). */
const groupByChapter = ({
  video,
  segments,
}: {
  video: VideoDetail;
  segments: SegmentSummary[];
}) => {
  const groups: { title: string | null; segments: SegmentSummary[] }[] = [];
  let current: number | null | undefined;
  for (const segment of segments) {
    const last = groups.at(-1);
    if (last && segment.chapter_idx === current) {
      last.segments.push(segment);
      continue;
    }
    current = segment.chapter_idx;
    groups.push({
      title:
        current === null ? null : (video.chapters?.[current]?.title ?? null),
      segments: [segment],
    });
  }
  return groups;
};

const InProgress = ({ video }: { video: VideoDetail }) => (
  <EmptyState
    icon={LoaderCircle}
    title={
      video.status === "transcribing"
        ? "Transcribing the video"
        : "Splitting the transcript into segments"
    }
    body="Long videos take a few minutes. Refresh to check; the transcript appears here when it's ready."
  />
);

export const VideoScreen = () => {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const focusSegment = params.get("segment");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { configured } = useConfigState();
  const notice = useNotice();
  const [confirmDelete, setConfirmDelete] = useState(false);

  const query = useQuery({
    queryKey: ["video", id],
    queryFn: () => api.getVideo(id),
    enabled: configured && id.length > 0,
  });
  const video = query.data?.video;
  const segments = useMemo(() => query.data?.segments ?? [], [query.data]);
  const queue = useMemo(
    () =>
      new Map(
        (query.data?.review_queue ?? []).map((q) => [
          q.segment_id,
          q.in_review,
        ]),
      ),
    [query.data],
  );
  const groups = useMemo(
    () => (video ? groupByChapter({ video, segments }) : []),
    [video, segments],
  );

  const focusedRow = useRef<HTMLDivElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll once the segments arrive
  useEffect(() => {
    focusedRow.current?.scrollIntoView({ block: "center" });
  }, [focusSegment, segments.length]);

  const refresh = () => {
    query.refetch();
    queryClient.invalidateQueries({ queryKey: ["videos"] });
  };

  const setReview = useMutation({
    mutationFn: (on: boolean) =>
      api.updateVideo({ id, body: { review_enabled: on } }),
    onSuccess: refresh,
  });
  const queueReview = useMutation({
    mutationFn: () => api.queueVideoReview(id),
    onSuccess: (res) => {
      notice.show(
        res.queued > 0
          ? `${plural({ n: res.queued, one: "segment", many: "segments" })} queued for review`
          : "Nothing new to review",
      );
      refresh();
    },
  });
  const retry = useMutation({
    mutationFn: () => api.retryVideo(id),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.deleteVideo(id),
    onSuccess: async () => {
      setConfirmDelete(false);
      queryClient.removeQueries({ queryKey: ["video", id] });
      await queryClient.invalidateQueries({ queryKey: ["videos"] });
      navigate("/?shelf=videos", { replace: true });
    },
  });

  const back = (
    <IconButton
      icon={ChevronLeft}
      label="Back"
      variant="tonal"
      onClick={() => navigate(-1)}
    />
  );
  const refreshControl = (
    <RefreshControl
      onRefresh={refresh}
      refreshing={query.isFetching}
      updatedAt={query.dataUpdatedAt}
      failed={query.isError}
    />
  );

  if (query.isError && !video)
    return (
      <>
        <PageHeader title={back} actions={refreshControl} />
        <EmptyState
          icon={CloudOff}
          tone="danger"
          title="Couldn't load the video"
          body={errorMessage(query.error)}
        >
          <Button icon={RefreshCw} onClick={refresh}>
            Try again
          </Button>
        </EmptyState>
      </>
    );

  if (!video)
    return (
      <>
        <PageHeader title={back} />
        <div className="flex flex-col gap-3 px-10">
          <Skeleton className="h-6 w-96 rounded-sm" />
          <Skeleton className="h-4 w-60 rounded-sm" />
          <Skeleton className="mt-6 h-40 w-full rounded-md" />
        </div>
      </>
    );
  const cost = videoCost(video);

  const unreviewed = segments.filter(
    (s) => s.review_status === null && !queue.has(s.id),
  ).length;

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-4">
            {back}
            <span dir="auto" className="font-ar">
              {video.title}
            </span>
          </span>
        }
        sub={
          <span className="flex items-center gap-3 pl-14">
            <StatusPill tone={VIDEO_STATUS_TONE[video.status]}>
              {VIDEO_STATUS_LABEL[video.status]}
            </StatusPill>
            {[
              videoMeta(video),
              cost ? videoCostDetail(cost) : null,
              video.channel,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        }
        actions={
          <>
            {refreshControl}
            <a
              href={video.url}
              target="_blank"
              rel="noreferrer"
              className="press inline-flex h-9 items-center gap-2 rounded-md bg-surface-2 px-3 text-small font-semibold text-ink"
            >
              <ExternalLink size={16} />
              YouTube
            </a>
            <IconButton
              icon={Trash2}
              label="Delete video"
              onClick={() => setConfirmDelete(true)}
            />
          </>
        }
      >
        {video.status === "done" && (
          <div className="flex items-center gap-4 pl-14">
            <FieldLabel>Opus review</FieldLabel>
            <Segmented
              className="w-[140px]"
              value={video.review_enabled ? "on" : "off"}
              onChange={(v) => setReview.mutate(v === "on")}
              options={[
                { value: "off", label: "Off" },
                { value: "on", label: "On" },
              ]}
            />
            {video.review_enabled && unreviewed > 0 && (
              <Button
                size="sm"
                variant="secondary"
                icon={ReviewIcon}
                loading={queueReview.isPending}
                onClick={() => queueReview.mutate()}
              >
                Review{" "}
                {plural({ n: unreviewed, one: "segment", many: "segments" })}
              </Button>
            )}
            {(setReview.isError || queueReview.isError) && (
              <span className="text-small text-danger">
                {errorMessage(setReview.error ?? queueReview.error)}
              </span>
            )}
          </div>
        )}
      </PageHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-10 pb-10">
        {video.status === "failed" && (
          <div className="flex flex-col gap-3">
            <ErrorBanner title="Transcription failed">
              {video.error ?? "The API gave no reason."}
            </ErrorBanner>
            <Button
              className="self-start"
              icon={RotateCw}
              loading={retry.isPending}
              onClick={() => retry.mutate()}
            >
              Try again
            </Button>
            {retry.isError && (
              <span className="text-small text-danger">
                {errorMessage(retry.error)}
              </span>
            )}
          </div>
        )}
        {(video.status === "transcribing" || video.status === "processing") && (
          <InProgress video={video} />
        )}
        {groups.map((group, i) => (
          <section
            // biome-ignore lint/suspicious/noArrayIndexKey: chapters never reorder
            key={i}
            className="flex flex-col gap-1"
          >
            {group.title && (
              <h2
                dir="auto"
                className="border-b border-line px-4 pb-2 font-ar text-section font-bold text-ink"
              >
                {group.title}
              </h2>
            )}
            {group.segments.map((s) => (
              <SegmentRow
                key={s.id}
                segment={s}
                youtubeId={video.youtube_id}
                queue={queue}
                focused={s.id === focusSegment}
                rowRef={
                  s.id === focusSegment
                    ? (el) => {
                        focusedRow.current = el;
                      }
                    : undefined
                }
              />
            ))}
          </section>
        ))}
      </div>

      <Notice text={notice.notice} />
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this video?"
        width="w-[420px]"
      >
        <p className="text-body text-ink-2">
          Removes its transcript, its{" "}
          {plural({ n: video.segment_count, one: "segment", many: "segments" })}{" "}
          and their search entries. This can't be undone.
        </p>
        {remove.isError && (
          <p className="text-small text-danger">{errorMessage(remove.error)}</p>
        )}
        <div className="mt-2 flex items-center gap-3">
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            onClick={() => setConfirmDelete(false)}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            variant="danger"
            icon={Trash2}
            loading={remove.isPending}
            onClick={() => remove.mutate()}
          >
            Delete video
          </Button>
        </div>
      </Dialog>
    </>
  );
};
