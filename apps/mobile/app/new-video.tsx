import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ActionBar, Button, Header, T, TextField } from "@/components/ui";
import { type WorkChoice, WorkPicker } from "@/components/work-fields";
import { api } from "@/lib/api";
import { useConfigState } from "@/lib/config-context";
import { videoErrorMessage } from "@/lib/videos";

export default function NewVideoScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { configured } = useConfigState();
  const [url, setUrl] = useState("");
  const [work, setWork] = useState<WorkChoice>({ kind: "none" });

  const works =
    useQuery({
      queryKey: ["works"],
      queryFn: api.listWorks,
      enabled: configured,
    }).data ?? [];

  const mutation = useMutation({
    mutationFn: () =>
      api.createVideo({
        url: url.trim(),
        work_id: work.kind === "existing" ? work.id : null,
      }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["videos"] });
      const id = "video" in result ? result.video.id : result.existingId;
      router.replace(`/video/${id}`);
    },
    onError: (err) =>
      Alert.alert("Couldn't add the video", videoErrorMessage(err)),
  });

  return (
    <KeyboardAvoidingView
      className="flex-1 bg-bg"
      style={{ paddingTop: insets.top }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <Header title="Add video" left="x" onLeft={() => router.back()} />

      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 24, paddingBottom: 24 }}
        keyboardShouldPersistTaps="handled"
      >
        <TextField
          label="YouTube link"
          value={url}
          onChangeText={setUrl}
          placeholder="https://youtu.be/…"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          helper="A lecture up to 4 hours long. A link already in the library opens it instead."
          className="mt-2"
        />

        <View className="mt-6">
          <WorkPicker
            works={works}
            value={work}
            onChange={setWork}
            allowNone
            allowNew={false}
          />
        </View>
      </ScrollView>

      <ActionBar>
        <T variant="caption" className="text-center font-body text-ink-3">
          Transcription costs $0.20 per hour of audio.
        </T>
        <Button
          label={mutation.isPending ? "Adding…" : "Add and transcribe"}
          loading={mutation.isPending}
          disabled={!url.trim()}
          onPress={() => mutation.mutate()}
        />
      </ActionBar>
    </KeyboardAvoidingView>
  );
}
