import { usd2, VIDEO_STATUS_LABEL, type Video, videoCost } from "@qiraa/shared";
import {
  ChevronRight,
  CloudOff,
  MonitorPlay,
  Plus,
  RefreshCw,
  Video as VideoIcon,
} from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button, EmptyState, Skeleton, StatusPill } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { ago } from "@/lib/format";
import { VIDEO_STATUS_TONE, videoMeta } from "@/lib/videos";

const totalCost = (video: Video): string | null => {
  const cost = videoCost(video);
  return cost ? usd2(cost.totalUsd) : null;
};

const VideoRow = ({ video }: { video: Video }) => (
  <Link
    to={`/video/${video.id}`}
    className="flex items-center gap-4 border-b border-line px-4 py-3 last:border-b-0 hover:bg-surface-2"
  >
    <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
      <MonitorPlay size={20} />
    </span>
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span
        dir="auto"
        className="truncate text-left font-ar text-body font-bold leading-normal text-ink"
      >
        {video.title}
      </span>
      <span className="truncate text-small text-ink-2">
        {[
          videoMeta(video),
          totalCost(video),
          `added ${ago(video.created_at)}`,
          video.channel,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </div>
    <StatusPill tone={VIDEO_STATUS_TONE[video.status]}>
      {VIDEO_STATUS_LABEL[video.status]}
    </StatusPill>
    <ChevronRight size={16} className="shrink-0 text-ink-3" />
  </Link>
);

/** The Library's Videos shelf: every lecture, newest first. */
export const VideoShelf = ({
  videos,
  loading,
  error,
  filter,
  onRetry,
}: {
  videos: Video[] | undefined;
  loading: boolean;
  error: unknown;
  filter: string;
  onRetry: () => void;
}) => {
  const navigate = useNavigate();
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!videos || !needle) return videos ?? [];
    return videos.filter((v) =>
      [v.title, v.channel].some((s) => s?.toLowerCase().includes(needle)),
    );
  }, [videos, filter]);

  if (error && !videos)
    return (
      <EmptyState
        icon={CloudOff}
        tone="danger"
        title="Couldn't load your videos"
        body={errorMessage(error)}
      >
        <Button icon={RefreshCw} onClick={onRetry}>
          Try again
        </Button>
      </EmptyState>
    );

  if (loading)
    return (
      <div className="flex flex-col gap-3">
        {Array.from({ length: 4 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
          <Skeleton key={i} className="h-16 w-full rounded-md" />
        ))}
      </div>
    );

  if (videos?.length === 0)
    return (
      <EmptyState
        icon={VideoIcon}
        title="Add a video"
        body="Paste a YouTube link. The video is transcribed into timed segments you can read, search and open at any moment."
      >
        <Button icon={Plus} onClick={() => navigate("/new-video")}>
          Add video
        </Button>
      </EmptyState>
    );

  return (
    <div className="flex flex-col rounded-lg border border-line bg-surface">
      {shown.map((v) => (
        <VideoRow key={v.id} video={v} />
      ))}
      {shown.length === 0 && (
        <p className="px-4 py-6 text-center text-small text-ink-3">
          No video matches the filter.
        </p>
      )}
    </div>
  );
};
