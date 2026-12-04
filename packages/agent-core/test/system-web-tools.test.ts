import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { htmlToText, insideWorkspace, parseSearchResults, runCommand } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "sqa-ws-"));
const outside = mkdtempSync(join(tmpdir(), "sqa-out-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("workspace paths", () => {
  it("resolves paths inside the workspace, including new files", () => {
    mkdirSync(join(root, "src"));
    expect(insideWorkspace(root, "src/a.ts")).toBe(join(root, "src", "a.ts"));
    expect(insideWorkspace(root, "new/dir/file.txt")).toBe(join(root, "new", "dir", "file.txt"));
  });
  it("refuses paths and symlinks that leave it", () => {
    expect(() => insideWorkspace(root, "../x")).toThrow(/outside the workspace/);
    expect(() => insideWorkspace(root, "/etc/passwd")).toThrow(/outside the workspace/);
    symlinkSync(outside, join(root, "link"));
    expect(() => insideWorkspace(root, "link/secret.txt")).toThrow(/outside the workspace/);
  });
});

describe("commands", () => {
  it("returns combined output and the exit code, in the folder given", async () => {
    writeFileSync(join(root, "hello.txt"), "hi there");
    const r = await runCommand("cat hello.txt; echo oops >&2; exit 3", { cwd: root, timeoutMs: 10_000 });
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain("hi there");
    expect(r.output).toContain("oops");
    expect(r.timedOut).toBe(false);
  });
  it("stops commands that run too long", async () => {
    const r = await runCommand("sleep 30", { cwd: root, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
  });
  it("does not pass this app's secrets to commands", async () => {
    process.env.SQA_LIVE_ANTHROPIC_KEY = "sk-should-not-leak";
    process.env.SOME_API_KEY = "also-hidden";
    try {
      const r = await runCommand("env", { cwd: root, timeoutMs: 10_000 });
      expect(r.output).not.toContain("sk-should-not-leak");
      expect(r.output).not.toContain("also-hidden");
    } finally {
      delete process.env.SQA_LIVE_ANTHROPIC_KEY;
      delete process.env.SOME_API_KEY;
    }
  });
  it("stops when the run is cancelled", async () => {
    const ac = new AbortController();
    const p = runCommand("sleep 30", { cwd: root, timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const r = await p;
    expect(r.exitCode).not.toBe(0);
  });
});

describe("web pages", () => {
  it("turns HTML into readable text without scripts or styles", () => {
    const { title, text } = htmlToText(
      "<html><head><title>Docs &amp; more</title><style>p{}</style></head><body><script>evil()</script><h1>Intro</h1><p>One&nbsp;two</p><ul><li>a</li><li>b</li></ul></body></html>",
    );
    expect(title).toBe("Docs & more");
    expect(text).toBe("Intro\nOne two\n- a\n- b");
  });
  it("parses search results, skipping ads and unwrapping redirect links", () => {
    const html = `
      <div class="result results_links result--ad"><a class="result__a" href="https://ads.example/x">Ad</a></div>
      <div class="result results_links web-result"><h2 class="result__title"><a rel="nofollow" class="result__a" href="https://docs.example.org/a">Docs <b>A</b></a></h2>
        <a class="result__snippet" href="https://docs.example.org/a">The <b>first</b> result.</a></div>
      <div class="result results_links web-result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fb&amp;rut=1">B</a>
        <div class="result__snippet">Second</div></div>`;
    expect(parseSearchResults(html)).toEqual([
      { title: "Docs A", url: "https://docs.example.org/a", snippet: "The first result." },
      { title: "B", url: "https://example.net/b", snippet: "Second" },
    ]);
  });
});
