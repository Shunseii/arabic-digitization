import { Feather } from "@expo/vector-icons";
import { usd2, VIDEO_STATUS_LABEL, type Video, videoCost } from "@qiraa/shared";
import { useRouter } from "expo-router";
import { Fragment } from "react";
import { Pressable, View } from "react-native";
import {
  Badge,
  Button,
  Divider,
  EmptyState,
  ListCard,
  T,
} from "@/components/ui";
import { VIDEO_STATUS_TONE, videoMeta } from "@/lib/videos";
import { useColors } from "@/theme";

const totalCost = (video: Video): string | null => {
  const cost = videoCost(video);
  return cost ? usd2(cost.totalUsd) : null;
};

const VideoRow = ({ video }: { video: Video }) => {
  const c = useColors();
  const router = useRouter();
  return (
    <Pressable
      onPress={() => router.push(`/video/${video.id}`)}
      className="flex-row items-center gap-3.5 py-3.5 active:opacity-70"
    >
      <View className="size-12 items-center justify-center rounded-full bg-accent-soft">
        <Feather name="play" size={20} color={c.accent} />
      </View>
      <View className="flex-1 gap-1">
        <T
          variant="arSmall"
          className="font-ar-bold text-lg"
          style={{ textAlign: "left", writingDirection: "auto" }}
          numberOfLines={1}
        >
          {video.title}
        </T>
        <View className="flex-row items-center gap-2">
          <Badge
            label={VIDEO_STATUS_LABEL[video.status]}
            tone={VIDEO_STATUS_TONE[video.status]}
          />
          <T variant="small" className="flex-1 text-ink-3" numberOfLines={1}>
            {[videoMeta(video), totalCost(video)].filter(Boolean).join(" · ")}
          </T>
        </View>
      </View>
      <Feather name="chevron-right" size={18} color={c.ink3} />
    </Pressable>
  );
};

/** The Library's Videos shelf: every lecture, newest first. */
export const VideoShelf = ({
  videos,
  onAdd,
}: {
  videos: Video[];
  onAdd: () => void;
}) => {
  if (videos.length === 0)
    return (
      <View className="mt-16">
        <EmptyState
          icon="youtube"
          title="No videos yet"
          body="Add a YouTube link. The video is transcribed into timed segments you can read, search and open at any moment."
          action={<Button label="Add a video" icon="plus" onPress={onAdd} />}
        />
      </View>
    );
  return (
    <ListCard>
      {videos.map((v, i) => (
        <Fragment key={v.id}>
          {i > 0 ? <Divider /> : null}
          <VideoRow video={v} />
        </Fragment>
      ))}
    </ListCard>
  );
};
