import { Feather } from "@expo/vector-icons";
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
import * as Linking from "expo-linking";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Pressable, RefreshControl, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Header,
  IconButton,
  ListRow,
  Loading,
  ReviewBadge,
  Sheet,
  T,
} from "@/components/ui";
import { api } from "@/lib/api";
import { useConfigState } from "@/lib/config-context";
import { useGoBack } from "@/lib/navigation";
import { VIDEO_STATUS_TONE, videoErrorMessage, videoMeta } from "@/lib/videos";
import { useColors } from "@/theme";

type Row =
  | { kind: "chapter"; key: string; title: string }
  | { kind: "segment"; key: string; segment: SegmentSummary };

/** Segments with a heading row wherever a YouTube chapter starts. */
const transcriptRows = ({
  video,
  segments,
}: {
  video: VideoDetail;
  segments: SegmentSummary[];
}): Row[] => {
  const rows: Row[] = [];
  let chapter: number | null | undefined;
  for (const segment of segments) {
    if (segment.chapter_idx !== chapter) {
      chapter = segment.chapter_idx;
      const title = chapter === null ? null : video.chapters?.[chapter]?.title;
      if (title) rows.push({ kind: "chapter", key: `c${chapter}`, title });
    }
    rows.push({ kind: "segment", key: segment.id, segment });
  }
  return rows;
};

const SegmentRow = ({
  segment,
  youtubeId,
  queue,
  focused,
}: {
  segment: SegmentSummary;
  youtubeId: string;
  queue: ReadonlyMap<string, boolean>;
  focused: boolean;
}) => {
  const c = useColors();
  const review = segmentReviewState({ segment, queue, now: Date.now() });
  return (
    <View
      className={`gap-2 rounded-2xl px-4 py-3 ${focused ? "bg-accent-soft" : ""}`}
    >
      <View className="flex-row items-center gap-3">
        <Pressable
          onPress={() =>
            Linking.openURL(youtubeAt({ youtubeId, ms: segment.start_ms }))
          }
          hitSlop={8}
          className="flex-row items-center gap-1 active:opacity-70"
        >
          <Feather name="play-circle" size={14} color={c.accent} />
          <T variant="caption" className="font-body-semibold text-accent">
            {formatTimestamp(segment.start_ms)}
          </T>
        </Pressable>
        {review ? <ReviewBadge review={review} /> : null}
        {segment.text_edited_at !== null ? (
          <T variant="caption" className="font-body text-ink-3">
            Edited
          </T>
        ) : null}
        {segment.review_cost_usd !== null ? (
          <T variant="caption" className="ml-auto font-body text-ink-3">
            {usd4(segment.review_cost_usd)}
          </T>
        ) : null}
      </View>
      <T variant="arBody" selectable>
        {segment.text}
      </T>
    </View>
  );
};

export default function VideoScreen() {
  const insets = useSafeAreaInsets();
  const c = useColors();
  const goBack = useGoBack("/?shelf=videos");
  const queryClient = useQueryClient();
  const { configured } = useConfigState();
  const { id = "", segment: focusId } = useLocalSearchParams<{
    id: string;
    segment?: string;
  }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const listRef = useRef<FlatList<Row>>(null);

  const query = useQuery({
    queryKey: ["video", id],
    queryFn: () => api.getVideo(id),
    enabled: configured && id.length > 0,
  });
  const video = query.data?.video;
  const cost = video ? videoCost(video) : null;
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
  const rows = useMemo(
    () =>
      video
        ? transcriptRows({ video, segments: query.data?.segments ?? [] })
        : [],
    [video, query.data],
  );
  const focusIndex = focusId ? rows.findIndex((r) => r.key === focusId) : -1;

  useEffect(() => {
    if (focusIndex < 0) return;
    listRef.current?.scrollToIndex({
      index: focusIndex,
      viewPosition: 0.3,
      animated: false,
    });
  }, [focusIndex]);

  const refresh = () => {
    query.refetch();
    queryClient.invalidateQueries({ queryKey: ["videos"] });
  };
  const failed = (title: string) => (err: unknown) =>
    Alert.alert(title, videoErrorMessage(err));

  const setReview = useMutation({
    mutationFn: (on: boolean) =>
      api.updateVideo({ id, body: { review_enabled: on } }),
    onSuccess: refresh,
    onError: failed("Couldn't switch the review"),
  });
  const queueReview = useMutation({
    mutationFn: () => api.queueVideoReview(id),
    onSuccess: (res) => {
      Alert.alert(
        res.queued > 0 ? "Queued for review" : "Nothing new to review",
        res.queued > 0
          ? `${res.queued} ${res.queued === 1 ? "segment goes" : "segments go"} in the next review batch.`
          : "Every segment is reviewed, queued or hand-edited.",
      );
      refresh();
    },
    onError: failed("Couldn't queue the review"),
  });
  const retry = useMutation({
    mutationFn: () => api.retryVideo(id),
    onSuccess: refresh,
    onError: failed("Couldn't retry"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteVideo(id),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: ["video", id] });
      await queryClient.invalidateQueries({ queryKey: ["videos"] });
      goBack();
    },
    onError: failed("Couldn't delete the video"),
  });

  const confirmDelete = () => {
    setMenuOpen(false);
    Alert.alert(
      "Delete video?",
      "Removes its transcript, segments and search entries. Cannot be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => remove.mutate(),
        },
      ],
    );
  };

  if (!video)
    return (
      <View className="flex-1 bg-bg" style={{ paddingTop: insets.top }}>
        <Header onLeft={goBack} />
        {query.isError ? (
          <View className="mt-16">
            <EmptyState
              icon="cloud-off"
              title="Couldn't load the video"
              body={videoErrorMessage(query.error)}
              action={<Button label="Try again" onPress={refresh} />}
            />
          </View>
        ) : (
          <Loading />
        )}
      </View>
    );

  const unreviewed = (query.data?.segments ?? []).filter(
    (s) => s.review_status === null && !queue.has(s.id),
  ).length;
  const inProgress =
    video.status === "transcribing" || video.status === "processing";

  return (
    <View className="flex-1 bg-bg" style={{ paddingTop: insets.top }}>
      <Header
        onLeft={goBack}
        right={
          <IconButton
            icon="more-horizontal"
            onPress={() => setMenuOpen(true)}
          />
        }
      />
      <FlatList
        ref={listRef}
        data={rows}
        keyExtractor={(r) => r.key}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingBottom: insets.bottom + 24,
          gap: 4,
        }}
        refreshControl={
          <RefreshControl
            refreshing={query.isRefetching}
            onRefresh={refresh}
            tintColor={c.accent}
          />
        }
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          listRef.current?.scrollToOffset({
            offset: averageItemLength * index,
            animated: false,
          });
          setTimeout(
            () => listRef.current?.scrollToIndex({ index, viewPosition: 0.3 }),
            100,
          );
        }}
        ListHeaderComponent={
          <View className="gap-3 px-1 pb-4 pt-2">
            <T
              variant="arTitle"
              style={{ textAlign: "left", writingDirection: "auto" }}
              numberOfLines={3}
            >
              {video.title}
            </T>
            <View className="flex-row flex-wrap items-center gap-2">
              <Badge
                label={VIDEO_STATUS_LABEL[video.status]}
                tone={VIDEO_STATUS_TONE[video.status]}
              />
              <T variant="small" className="text-ink-3">
                {videoMeta(video)}
              </T>
              {video.channel ? (
                <T variant="small" className="text-ink-3">
                  {video.channel}
                </T>
              ) : null}
            </View>
            {cost ? (
              <T variant="small" className="text-ink-3">
                {videoCostDetail(cost)}
              </T>
            ) : null}
            {video.status === "failed" ? (
              <Card className="mt-2 gap-3 p-4">
                <T variant="bodyStrong" className="text-danger">
                  Transcription failed
                </T>
                <T variant="small" className="text-ink-2">
                  {video.error ?? "The API gave no reason."}
                </T>
                <Button
                  label="Try again"
                  icon="rotate-cw"
                  size="sm"
                  className="self-start"
                  loading={retry.isPending}
                  onPress={() => retry.mutate()}
                />
              </Card>
            ) : null}
            {inProgress ? (
              <View className="mt-12">
                <EmptyState
                  icon="loader"
                  title={
                    video.status === "transcribing"
                      ? "Transcribing the video"
                      : "Splitting it into segments"
                  }
                  body="Long videos take a few minutes. Pull down to check."
                />
              </View>
            ) : null}
          </View>
        }
        renderItem={({ item }) =>
          item.kind === "chapter" ? (
            <T
              variant="arSmall"
              className="mt-4 border-b border-line px-4 pb-2 font-ar-bold text-ink-2"
              style={{ textAlign: "left", writingDirection: "auto" }}
            >
              {item.title}
            </T>
          ) : (
            <SegmentRow
              segment={item.segment}
              youtubeId={video.youtube_id}
              queue={queue}
              focused={item.key === focusId}
            />
          )
        }
      />

      <Sheet
        visible={menuOpen}
        onClose={() => setMenuOpen(false)}
        title="Video"
      >
        <View className="pb-2">
          <ListRow
            icon="youtube"
            title="Open on YouTube"
            onPress={() => {
              setMenuOpen(false);
              Linking.openURL(video.url);
            }}
          />
          <ListRow
            icon="eye"
            title="Opus review"
            subtitle="Opus proofreads each segment's Arabic; costs money"
            value={video.review_enabled ? "On" : "Off"}
            disabled={setReview.isPending}
            onPress={() => setReview.mutate(!video.review_enabled)}
          />
          {video.review_enabled && unreviewed > 0 ? (
            <ListRow
              icon="check-circle"
              title={`Review ${unreviewed} ${unreviewed === 1 ? "segment" : "segments"}`}
              subtitle="Queues the segments never reviewed"
              onPress={() => {
                setMenuOpen(false);
                queueReview.mutate();
              }}
            />
          ) : null}
          {video.status === "failed" ? (
            <ListRow
              icon="rotate-cw"
              title="Retry transcription"
              onPress={() => {
                setMenuOpen(false);
                retry.mutate();
              }}
            />
          ) : null}
          <ListRow
            icon="trash-2"
            title="Delete video"
            subtitle="Removes the transcript and its segments"
            danger
            onPress={confirmDelete}
          />
        </View>
      </Sheet>
    </View>
  );
}
