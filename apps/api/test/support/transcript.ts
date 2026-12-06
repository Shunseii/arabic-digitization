// Synthetic ElevenLabs speech-to-text responses: generic Arabic words from a
// small vocabulary (no third-party transcript), shaped like the real thing
// (word and spacing entries, logprobs, speaker ids, seconds with 0.01 s
// resolution).

const VOCABULARY = [
  "قال",
  "العلماء",
  "في",
  "هذه",
  "المسألة",
  "إن",
  "الكتاب",
  "والسنة",
  "على",
  "أن",
  "الأمر",
  "من",
  "أهل",
  "العلم",
  "وهذا",
  "هو",
  "الصحيح",
  "عند",
  "الجمهور",
  "ثم",
];

export interface SyntheticWord {
  text: string;
  start: number;
  end: number;
  type: "word" | "spacing" | "audio_event";
  speaker_id: string;
  logprob: number;
}

const round = (seconds: number) => Math.round(seconds * 100) / 100;

// `words` spoken words, a sentence end every `sentenceWords` words, 0.4 s
// per word with 0.05 s spacing. Every 37th word is uncertain.
export function syntheticWords({
  words,
  sentenceWords = 12,
  speakerEvery = 0,
}: {
  words: number;
  sentenceWords?: number;
  speakerEvery?: number;
}): SyntheticWord[] {
  const out: SyntheticWord[] = [];
  let t = 0.1;
  for (let i = 0; i < words; i++) {
    const base = VOCABULARY[i % VOCABULARY.length] ?? "كلمة";
    const endsSentence = (i + 1) % sentenceWords === 0 || i === words - 1;
    const speaker =
      speakerEvery > 0 && Math.floor(i / speakerEvery) % 2 === 1
        ? "speaker_1"
        : "speaker_0";
    out.push({
      text: endsSentence ? `${base}.` : base,
      start: round(t),
      end: round(t + 0.35),
      type: "word",
      speaker_id: speaker,
      logprob: i % 37 === 0 ? -0.8 : -0.01,
    });
    if (i < words - 1) {
      out.push({
        text: " ",
        start: round(t + 0.35),
        end: round(t + 0.4),
        type: "spacing",
        speaker_id: speaker,
        logprob: -0.001,
      });
    }
    t += 0.4;
  }
  return out;
}

export function syntheticResponse(words: SyntheticWord[]): string {
  const spoken = words.filter((w) => w.type === "word").map((w) => w.text);
  return JSON.stringify({
    language_code: "ara",
    language_probability: 1,
    text: spoken.join(" "),
    words,
    transcription_id: "synthetic-transcription",
    audio_duration_secs: words.at(-1)?.end ?? 0,
  });
}
