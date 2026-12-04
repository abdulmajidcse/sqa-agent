import { ActionIcon, Group, Loader, Menu, Text, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconCheck, IconChevronDown, IconMicrophone, IconPlayerStopFilled } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { call } from "../api";

interface VoiceProvider {
  id: string;
  displayName: string;
  model: string;
}

const LANGUAGES: { code: string; label: string }[] = [
  { code: "", label: "Detect automatically" },
  { code: "en", label: "English" },
  { code: "bn", label: "Bangla" },
  { code: "hi", label: "Hindi" },
  { code: "ar", label: "Arabic" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "ja", label: "Japanese" },
  { code: "zh", label: "Chinese" },
];

/** Longest dictation; the provider's upload limit is far above this at Opus bitrates. */
const MAX_SECONDS = 600;

const load = (k: string) => {
  try {
    return localStorage.getItem(k) ?? "";
  } catch {
    return "";
  }
};
const save = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};

function toBase64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/**
 * Voice dictation in the composer: the mic records (only while the button shows it), the recording is transcribed by a
 * saved OpenAI or OpenRouter provider in main, and the text is added to the message for the user to edit and send. The
 * chevron picks the provider and the spoken language. Nothing is sent to the agent until the user sends the message.
 */
export function VoiceDictation({ onText, disabled }: { onText: (text: string) => void; disabled?: boolean }) {
  const [providers, setProviders] = useState<VoiceProvider[] | null>(null);
  const [providerId, setProviderId] = useState(() => load("sqa.voice.provider"));
  const [language, setLanguage] = useState(() => load("sqa.voice.language"));
  const [state, setState] = useState<"idle" | "recording" | "transcribing">("idle");
  const [seconds, setSeconds] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);

  const refresh = () =>
    call<VoiceProvider[]>("voice:providers").then(
      (l) => {
        setProviders(l);
        return l;
      },
      () => {
        setProviders([]);
        return [] as VoiceProvider[];
      },
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: load the list once; the menu refreshes it when opened.
  useEffect(() => {
    void refresh();
  }, []);
  // Stop the microphone if the composer goes away mid-recording.
  useEffect(
    () => () =>
      recorder.current?.stream.getTracks().forEach((t) => {
        t.stop();
      }),
    [],
  );

  useEffect(() => {
    if (state !== "recording") return;
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [state]);
  useEffect(() => {
    if (state === "recording" && seconds >= MAX_SECONDS) recorder.current?.stop();
  }, [seconds, state]);

  const provider = providers?.find((p) => p.id === providerId) ?? providers?.[0];
  const fail = (title: string, e: unknown) =>
    notifications.show({
      title,
      message: String((e as Error)?.message ?? e).replace(
        /^Error invoking remote method '[^']+': (Error: )?/,
        "",
      ),
      color: "red",
    });

  const start = async () => {
    const list = providers?.length ? providers : await refresh();
    // The provider is fixed when recording starts.
    const target = list.find((p) => p.id === providerId) ?? list[0];
    if (!target) {
      notifications.show({
        title: "Dictation needs an OpenAI or OpenRouter provider",
        message: "Add one in Settings → Models; Anthropic's API has no speech-to-text.",
        color: "yellow",
      });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      fail(
        "Microphone unavailable",
        (e as Error).name === "NotAllowedError"
          ? "Microphone access was denied. Allow it in System Settings → Privacy & Security → Microphone."
          : e,
      );
      return;
    }
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find(
      (t) => MediaRecorder.isTypeSupported(t),
    );
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => {
        t.stop();
      });
      recorder.current = null;
      if (!chunks.length) {
        setState("idle");
        return;
      }
      setState("transcribing");
      try {
        const blob = new Blob(chunks, { type: rec.mimeType || mimeType || "audio/webm" });
        const r = await call<{ text: string }>("voice:transcribe", {
          providerId: target.id,
          mimeType: blob.type,
          data: toBase64(await blob.arrayBuffer()),
          ...(language ? { language } : {}),
        });
        if (r.text) onText(r.text);
        else
          notifications.show({
            title: "No speech heard",
            message: "Try again closer to the microphone.",
            color: "gray",
          });
      } catch (e) {
        fail("Could not transcribe", e);
      } finally {
        setState("idle");
      }
    };
    recorder.current = rec;
    setSeconds(0);
    rec.start(1000);
    setState("recording");
  };

  const stop = () => recorder.current?.stop();

  return (
    <Group gap={0} wrap="nowrap">
      {state === "recording" && (
        <Text size="xs" c="red" ff="monospace" pr={4} aria-live="polite" data-testid="dictation-timer">
          {clock(seconds)}
        </Text>
      )}
      <Tooltip
        label={
          state === "recording"
            ? "Stop and transcribe"
            : provider
              ? `Dictate (${provider.displayName})`
              : "Dictate"
        }
      >
        <ActionIcon
          size={28}
          radius="xl"
          variant={state === "recording" ? "filled" : "subtle"}
          color={state === "recording" ? "red" : "gray"}
          aria-label={state === "recording" ? "Stop dictation" : "Dictate"}
          data-testid="dictate"
          disabled={disabled || state === "transcribing"}
          onClick={() => (state === "recording" ? stop() : void start())}
        >
          {state === "transcribing" ? (
            <Loader size={14} />
          ) : state === "recording" ? (
            <IconPlayerStopFilled size={13} />
          ) : (
            <IconMicrophone size={17} />
          )}
        </ActionIcon>
      </Tooltip>
      <Menu position="top-end" width={260} offset={6} withinPortal onOpen={() => void refresh()}>
        <Menu.Target>
          <ActionIcon
            size={20}
            variant="subtle"
            color="gray"
            aria-label="Dictation options"
            data-testid="dictation-menu"
            disabled={state !== "idle"}
          >
            <IconChevronDown size={13} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown p={4} mah={420} style={{ overflowY: "auto" }}>
          <Menu.Label>Transcribe with</Menu.Label>
          {providers?.length ? (
            providers.map((p) => (
              <Menu.Item
                key={p.id}
                rightSection={p.id === provider?.id ? <IconCheck size={14} /> : null}
                onClick={() => {
                  setProviderId(p.id);
                  save("sqa.voice.provider", p.id);
                }}
              >
                <Text size="sm">{p.displayName}</Text>
                <Text size="xs" c="var(--app-text-3)">
                  {p.model}
                </Text>
              </Menu.Item>
            ))
          ) : (
            <Text size="xs" c="var(--app-text-3)" px={10} py={6} lh={1.4}>
              Add an OpenAI or OpenRouter provider in Settings to dictate. Anthropic's API has no
              speech-to-text.
            </Text>
          )}
          <Menu.Divider />
          <Menu.Label>Language</Menu.Label>
          {LANGUAGES.map((l) => (
            <Menu.Item
              key={l.code || "auto"}
              rightSection={l.code === language ? <IconCheck size={14} /> : null}
              onClick={() => {
                setLanguage(l.code);
                save("sqa.voice.language", l.code);
              }}
            >
              <Text size="sm">{l.label}</Text>
            </Menu.Item>
          ))}
        </Menu.Dropdown>
      </Menu>
    </Group>
  );
}
