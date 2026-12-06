import { type ProviderConfig, ProviderError } from "./config";

/** Provider types that can turn speech into text (Anthropic's API has no speech-to-text endpoint). */
export const TRANSCRIPTION_TYPES: readonly ProviderConfig["type"][] = ["openai", "openrouter"];

export const canTranscribe = (type: ProviderConfig["type"]) => TRANSCRIPTION_TYPES.includes(type);

/** Largest recording sent for transcription (OpenAI's upload limit is 25 MB). */
export const MAX_TRANSCRIBE_BYTES = 24 * 1024 * 1024;

const isOpenRouter = (baseUrl: string | null | undefined) => {
  try {
    return !!baseUrl && /(^|\.)openrouter\.ai$/.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
};

/** The speech model used for a provider: OpenRouter names models by vendor. */
export function transcriptionModel(config: Pick<ProviderConfig, "baseUrl" | "type">) {
  return config.type === "openrouter" || isOpenRouter(config.baseUrl)
    ? "openai/gpt-transcribe"
    : "gpt-transcribe";
}

const FORMATS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
};

export function audioFormat(mimeType: string) {
  const format = FORMATS[mimeType.split(";")[0]!.trim().toLowerCase()];
  if (!format) throw new ProviderError(`${mimeType} recordings can't be transcribed`, "bad_request", false);
  return format;
}

export interface TranscribeInput {
  audio: Buffer;
  mimeType: string;
  /** ISO-639-1 code, e.g. "en". Detected from the audio when absent. */
  language?: string;
  /** Words the speaker is likely to use (product names, the site under test). */
  prompt?: string;
  /**
   * "multipart" is OpenAI's `/audio/transcriptions` form upload; "json" is OpenRouter's base64 body. Chosen from the
   * base URL unless given.
   */
  style?: "multipart" | "json";
  signal?: AbortSignal;
}

/**
 * Speech to text through a saved OpenAI-style provider: `POST {baseUrl}/audio/transcriptions`. The audio goes only to
 * that provider and is not kept.
 */
export async function transcribe(
  config: ProviderConfig,
  apiKey: string | undefined,
  input: TranscribeInput,
): Promise<{ text: string; model: string }> {
  if (!canTranscribe(config.type))
    throw new ProviderError(
      `${config.displayName} can't transcribe speech; use an OpenAI or OpenRouter provider`,
      "bad_request",
      false,
    );
  if (!input.audio.byteLength) throw new ProviderError("the recording is empty", "bad_request", false);
  if (input.audio.byteLength > MAX_TRANSCRIBE_BYTES)
    throw new ProviderError("the recording is too long to transcribe", "bad_request", false);
  const format = audioFormat(input.mimeType);
  const model = transcriptionModel(config);
  const router = config.type === "openrouter" || isOpenRouter(config.baseUrl);
  const base = (
    config.baseUrl ?? (router ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1")
  ).replace(/\/+$/, "");
  const style = input.style ?? (router ? "json" : "multipart");
  const headers: Record<string, string> = {
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    ...config.customHeaders,
  };
  let body: FormData | string;
  if (style === "json") {
    headers["content-type"] = "application/json";
    body = JSON.stringify({
      model,
      input_audio: { data: input.audio.toString("base64"), format },
      ...(input.language ? { language: input.language } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
    });
  } else {
    const form = new FormData();
    form.append("model", model);
    form.append(
      "file",
      new Blob([new Uint8Array(input.audio)], { type: input.mimeType.split(";")[0] }),
      `speech.${format}`,
    );
    if (input.language) form.append("language", input.language);
    if (input.prompt) form.append("prompt", input.prompt);
    body = form;
  }
  const timeout = AbortSignal.timeout(Math.max(config.timeoutMs, 60_000));
  let res: Response;
  try {
    res = await fetch(`${base}/audio/transcriptions`, {
      method: "POST",
      headers,
      body,
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
    });
  } catch (error) {
    if (input.signal?.aborted) throw new ProviderError("transcription cancelled", "cancelled", false);
    throw new ProviderError(
      timeout.aborted ? "transcription timed out" : `network error: ${(error as Error).message}`,
      timeout.aborted ? "timeout" : "network",
      true,
    );
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    const kind =
      res.status === 401 || res.status === 403
        ? "auth"
        : res.status === 429
          ? "rate_limit"
          : res.status >= 500
            ? "server"
            : "bad_request";
    throw new ProviderError(
      `transcription failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      kind,
      kind === "rate_limit" || kind === "server",
    );
  }
  const json = (await res.json().catch(() => ({}))) as { text?: unknown };
  if (typeof json.text !== "string")
    throw new ProviderError("the provider returned no transcript", "invalid_response", false);
  return { text: json.text.trim(), model };
}
