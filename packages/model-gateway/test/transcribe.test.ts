import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audioFormat, canTranscribe, type ProviderConfig, transcribe, transcriptionModel } from "../src";

let server: Server;
let base: string;
let last: { url?: string; headers: IncomingMessage["headers"]; body: Buffer } = {
  headers: {},
  body: Buffer.alloc(0),
};
let status = 200;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    last = { url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { text: "  open the login page  " } : { error: "bad key" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise((r) => server.close(r)));

const cfg = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: "p1",
  displayName: "OpenAI",
  type: "openai",
  baseUrl: base,
  model: "gpt-6.2-astra",
  apiKeyRef: "k",
  customHeaders: {},
  timeoutMs: 10_000,
  maxRetries: 0,
  capabilityOverrides: {},
  ...over,
});
const audio = Buffer.from("fake-webm-bytes");

describe("transcribe", () => {
  it("uploads the recording as an OpenAI multipart form and returns the trimmed text", async () => {
    status = 200;
    const r = await transcribe(cfg(), "sk-test", {
      audio,
      mimeType: "audio/webm;codecs=opus",
      language: "en",
    });
    expect(r).toEqual({ text: "open the login page", model: "gpt-transcribe" });
    expect(last.url).toBe("/v1/audio/transcriptions");
    expect(last.headers.authorization).toBe("Bearer sk-test");
    expect(String(last.headers["content-type"])).toMatch(/^multipart\/form-data; boundary=/);
    const body = last.body.toString();
    expect(body).toContain('name="model"\r\n\r\ngpt-transcribe');
    expect(body).toContain('filename="speech.webm"');
    expect(body).toContain("fake-webm-bytes");
    expect(body).toContain('name="language"\r\n\r\nen');
  });

  it("sends OpenRouter's JSON body with base64 audio and a vendor-prefixed model", async () => {
    const r = await transcribe(cfg({ type: "openrouter" }), "sk-or", {
      audio,
      mimeType: "audio/ogg",
      style: "json",
    });
    expect(r.text).toBe("open the login page");
    expect(JSON.parse(last.body.toString())).toEqual({
      model: "openai/gpt-transcribe",
      input_audio: { data: audio.toString("base64"), format: "ogg" },
    });
    expect(transcriptionModel({ type: "openai", baseUrl: "https://openrouter.ai/api/v1" })).toBe(
      "openai/gpt-transcribe",
    );
  });

  it("refuses Anthropic providers, unknown formats and empty recordings, and reports HTTP errors", async () => {
    expect(canTranscribe("anthropic")).toBe(false);
    await expect(
      transcribe(cfg({ type: "anthropic" }), "k", { audio, mimeType: "audio/webm" }),
    ).rejects.toThrow(/can't transcribe/);
    expect(() => audioFormat("video/x-flv")).toThrow(/can't be transcribed/);
    await expect(transcribe(cfg(), "k", { audio: Buffer.alloc(0), mimeType: "audio/webm" })).rejects.toThrow(
      /empty/,
    );
    status = 401;
    await expect(transcribe(cfg(), "bad", { audio, mimeType: "audio/webm" })).rejects.toMatchObject({
      kind: "auth",
    });
    status = 200;
  });
});
