import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Button,
  Chip,
  ErrorBanner,
  FieldLabel,
  IconButton,
  PageHeader,
  TextField,
} from "@/components/ui";
import { api } from "@/lib/api";
import { useConfigState } from "@/lib/config-context";
import { videoErrorMessage } from "@/lib/videos";

const WORKS_SHOWN = 3;

export const NewVideoScreen = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { configured } = useConfigState();

  const [url, setUrl] = useState("");
  const [workId, setWorkId] = useState<string | null>(null);
  const [allWorks, setAllWorks] = useState(false);

  const works =
    useQuery({
      queryKey: ["works"],
      queryFn: api.listWorks,
      enabled: configured,
    }).data ?? [];
  const shownWorks = allWorks
    ? works
    : works.filter((w, i) => i < WORKS_SHOWN || w.id === workId);

  const mutation = useMutation({
    mutationFn: () => api.createVideo({ url: url.trim(), work_id: workId }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["videos"] });
      const id = "video" in result ? result.video.id : result.existingId;
      navigate(`/video/${id}`, { replace: true });
    },
  });

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-4">
            <IconButton
              icon={ChevronLeft}
              label="Back"
              variant="tonal"
              onClick={() => navigate(-1)}
            />
            Add video
          </span>
        }
      />
      <div className="flex min-h-0 flex-1 justify-center overflow-y-auto">
        <form
          className="flex w-[560px] flex-col gap-5 pb-10"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) mutation.mutate();
          }}
        >
          <TextField
            label="YouTube link"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://youtu.be/…"
            helper="A lecture up to 4 hours long. Transcription costs $0.20 per hour of audio; adding a link already in the library opens it instead."
            autoFocus
          />

          <div className="flex flex-col gap-2">
            <FieldLabel>Work · optional</FieldLabel>
            <div className="flex flex-wrap items-center gap-2">
              <Chip selected={workId === null} onClick={() => setWorkId(null)}>
                None
              </Chip>
              {shownWorks.map((w) => (
                <Chip
                  key={w.id}
                  selected={workId === w.id}
                  onClick={() => setWorkId(w.id)}
                >
                  <span dir="rtl" className="font-ar">
                    {w.name}
                  </span>
                </Chip>
              ))}
              {!allWorks && works.length > shownWorks.length && (
                <Chip onClick={() => setAllWorks(true)}>More…</Chip>
              )}
            </div>
            <span className="text-small text-ink-3">
              A lecture on a book you study: its segments are found under that
              work in search.
            </span>
          </div>

          {mutation.isError && (
            <ErrorBanner title="Couldn't add the video">
              {videoErrorMessage(mutation.error)}
            </ErrorBanner>
          )}

          <Button
            type="submit"
            className="w-full"
            disabled={!url.trim()}
            loading={mutation.isPending}
          >
            {mutation.isPending ? "Adding…" : "Add and transcribe"}
          </Button>
        </form>
      </div>
    </>
  );
};
