import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type AnyTool, defineTool } from "@sqa/tool-registry";
import { z } from "zod";
import type { ToolContext } from "../context";

/**
 * Commands and files on the user's computer, for general chats (coding, scripts, anything a terminal can do), like
 * Claude Code. They are offered only when the run has a workspace folder. Every call goes through the policy: a
 * command is `execute` risk (Auto runs it, Accept changes and Ask first ask, Read-only denies it), writes are
 * `mutate`, reads are `read`. File paths must stay inside the workspace; commands start there but, like any shell,
 * can reach the rest of the computer, which is why they are gated by the mode.
 */
function base(name: string, description: string) {
  return {
    name,
    description,
    category: "system" as const,
    environments: "all" as const,
    // The runtime offers these only when the run has a workspace.
    enabledByDefault: true,
    audit: { category: "system", recordsArguments: true },
  };
}

const MAX_OUTPUT = 30_000;
const MAX_READ = 200_000;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "out",
  "target",
  "__pycache__",
  ".venv",
]);

function workspace(ctx: ToolContext) {
  if (!ctx.workspace) throw new Error("this chat has no workspace folder");
  return ctx.workspace;
}

/** Resolves a path inside the workspace; symlinks that lead outside are refused too. */
export function insideWorkspace(root: string, path: string) {
  const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const full = resolve(root, expanded);
  const realRoot = realpathSync(root);
  let probe = full;
  // The deepest existing ancestor decides where the path really points.
  while (true) {
    try {
      probe = realpathSync(probe);
      break;
    } catch {
      const up = dirname(probe);
      if (up === probe) break;
      probe = up;
    }
  }
  const rel = relative(realRoot, probe);
  const relFull = relative(resolve(root), full);
  if (rel.startsWith("..") || isAbsolute(rel) || relFull.startsWith("..") || isAbsolute(relFull))
    throw new Error(`${path} is outside the workspace (${root})`);
  return full;
}

/** Keeps the head and tail of long output, like a terminal scrollback. */
function clip(s: string, max = MAX_OUTPUT) {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n… [${s.length - max} characters cut] …\n${s.slice(-half)}`;
}

/** Environment for commands: the user's own, minus this app's secrets and Electron's switches. */
function commandEnv() {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(SQA_|ELECTRON_)|(_KEY|_TOKEN|_SECRET|PASSWORD)$/i.test(k)) continue;
    env[k] = v;
  }
  env.TERM = "dumb";
  env.NO_COLOR = "1";
  return env;
}

export function runCommand(
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
  const shell = process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
  return new Promise((done, fail) => {
    const child = spawn(shell, args, {
      cwd: opts.cwd,
      env: commandEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let output = "";
    let timedOut = false;
    const add = (b: Buffer) => {
      output += b.toString("utf8");
      // Keep memory bounded on chatty commands; the head and tail survive.
      if (output.length > MAX_OUTPUT * 4) output = clip(output, MAX_OUTPUT * 2);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const kill = () => {
      try {
        // The whole process group, so `npm run dev` and friends stop with their children.
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", kill, { once: true });
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", kill);
      done({ exitCode: code, output: clip(output), timedOut });
    });
  });
}

const RunInput = z
  .object({
    command: z.string().min(1).max(10_000),
    /** Folder to run in, relative to the workspace. */
    cwd: z.string().max(1000).optional(),
    timeoutSeconds: z.number().int().min(1).max(600).default(120),
  })
  .strict();
const ReadInput = z
  .object({
    path: z.string().min(1).max(1000),
    /** First line to return (1-based). */
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(5000).optional(),
  })
  .strict();
const WriteInput = z
  .object({ path: z.string().min(1).max(1000), content: z.string().max(2_000_000) })
  .strict();
const EditInput = z
  .object({
    path: z.string().min(1).max(1000),
    oldText: z.string().min(1).max(200_000),
    newText: z.string().max(200_000),
    replaceAll: z.boolean().default(false),
  })
  .strict();
const ListInput = z
  .object({ path: z.string().max(1000).default("."), depth: z.number().int().min(1).max(4).default(2) })
  .strict();
const SearchInput = z
  .object({
    pattern: z.string().min(1).max(500),
    path: z.string().max(1000).default("."),
    /** Only files whose name ends with this, e.g. ".ts". */
    extension: z.string().max(20).optional(),
  })
  .strict();

function walk(root: string, dir: string, depth: number, out: string[], max = 2000) {
  if (out.length >= max) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= max) return;
    if (e.name.startsWith(".") && e.name !== ".github") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      out.push(`${relative(root, p)}${sep}`);
      if (depth > 1) walk(root, p, depth - 1, out, max);
    } else if (e.isFile()) out.push(relative(root, p));
  }
}

const isBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

export const systemTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "system_run_command",
      "Run a shell command on the user's computer in the workspace folder (or cwd inside it) and get its combined output and exit code. Use it to build, test, run scripts, use git, install packages and inspect the system. Non-interactive only: commands cannot read input; long-running servers time out. Output is cut to 30,000 characters.",
    ),
    input: RunInput,
    output: z.object({
      exitCode: z.number().nullable(),
      output: z.string(),
      timedOut: z.boolean(),
      cwd: z.string(),
    }),
    risk: "execute",
    approval: "policy",
    mutating: true,
    handler: async (input: z.infer<typeof RunInput>, ctx) => {
      const root = workspace(ctx);
      const cwd = input.cwd ? insideWorkspace(root, input.cwd) : root;
      const r = await runCommand(input.command, {
        cwd,
        timeoutMs: input.timeoutSeconds * 1000,
        signal: ctx.signal,
      });
      return { ...r, output: ctx.redactor.text(r.output), cwd: relative(root, cwd) || "." };
    },
  }),
  defineTool({
    ...base(
      "system_read_file",
      "Read a text file in the workspace, with line numbers. Use offset and limit for long files.",
    ),
    input: ReadInput,
    output: z.object({
      path: z.string(),
      totalLines: z.number(),
      content: z.string(),
      truncated: z.boolean(),
    }),
    risk: "read",
    approval: "never",
    mutating: false,
    handler: async (input: z.infer<typeof ReadInput>, ctx) => {
      const root = workspace(ctx);
      const full = insideWorkspace(root, input.path);
      const buf = readFileSync(full);
      if (isBinary(buf)) throw new Error(`${input.path} is a binary file`);
      const lines = buf.toString("utf8").split("\n");
      const from = (input.offset ?? 1) - 1;
      const slice = lines.slice(from, input.limit ? from + input.limit : undefined);
      let content = slice.map((l, i) => `${String(from + i + 1).padStart(5)}\t${l}`).join("\n");
      const truncated = content.length > MAX_READ || from + slice.length < lines.length;
      content = content.slice(0, MAX_READ);
      return {
        path: relative(root, full),
        totalLines: lines.length,
        content: ctx.redactor.text(content),
        truncated,
      };
    },
  }),
  defineTool({
    ...base(
      "system_write_file",
      "Create or overwrite a file in the workspace with the given content. Folders are created as needed.",
    ),
    input: WriteInput,
    output: z.object({ path: z.string(), bytes: z.number(), created: z.boolean() }),
    risk: "mutate",
    approval: "policy",
    mutating: true,
    handler: async (input: z.infer<typeof WriteInput>, ctx) => {
      const root = workspace(ctx);
      const full = insideWorkspace(root, input.path);
      let created = true;
      try {
        created = !statSync(full).isFile();
      } catch {}
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, input.content);
      return { path: relative(root, full), bytes: Buffer.byteLength(input.content), created };
    },
  }),
  defineTool({
    ...base(
      "system_edit_file",
      "Replace exact text in a workspace file. oldText must match exactly once unless replaceAll is true; read the file first.",
    ),
    input: EditInput,
    output: z.object({ path: z.string(), replacements: z.number() }),
    risk: "mutate",
    approval: "policy",
    mutating: true,
    handler: async (input: z.infer<typeof EditInput>, ctx) => {
      const root = workspace(ctx);
      const full = insideWorkspace(root, input.path);
      const text = readFileSync(full, "utf8");
      const count = text.split(input.oldText).length - 1;
      if (count === 0) throw new Error("oldText was not found; read the file and copy the text exactly");
      if (count > 1 && !input.replaceAll)
        throw new Error(
          `oldText matches ${count} times; add surrounding lines to make it unique or set replaceAll`,
        );
      writeFileSync(
        full,
        input.replaceAll
          ? text.split(input.oldText).join(input.newText)
          : text.replace(input.oldText, () => input.newText),
      );
      return { path: relative(root, full), replacements: input.replaceAll ? count : 1 };
    },
  }),
  defineTool({
    ...base(
      "system_list_files",
      "List files and folders in the workspace (skips hidden, dependency and build folders).",
    ),
    input: ListInput,
    output: z.object({ root: z.string(), entries: z.array(z.string()), truncated: z.boolean() }),
    risk: "read",
    approval: "never",
    mutating: false,
    handler: async (input: z.infer<typeof ListInput>, ctx) => {
      const root = workspace(ctx);
      const dir = insideWorkspace(root, input.path);
      const entries: string[] = [];
      walk(dir, dir, input.depth, entries);
      return { root: relative(root, dir) || ".", entries, truncated: entries.length >= 2000 };
    },
  }),
  defineTool({
    ...base(
      "system_search_files",
      "Search text files in the workspace for a regular expression (case-insensitive) and get matching lines with file and line number.",
    ),
    input: SearchInput,
    output: z.object({
      matches: z.array(z.object({ path: z.string(), line: z.number(), text: z.string() })),
      truncated: z.boolean(),
    }),
    risk: "read",
    approval: "never",
    mutating: false,
    handler: async (input: z.infer<typeof SearchInput>, ctx) => {
      const root = workspace(ctx);
      const dir = insideWorkspace(root, input.path);
      let re: RegExp;
      try {
        re = new RegExp(input.pattern, "i");
      } catch (e) {
        throw new Error(`invalid pattern: ${(e as Error).message}`);
      }
      const files: string[] = [];
      walk(dir, dir, 12, files, 20_000);
      const matches: { path: string; line: number; text: string }[] = [];
      for (const f of files) {
        if (f.endsWith(sep) || (input.extension && !f.endsWith(input.extension))) continue;
        const full = join(dir, f);
        let buf: Buffer;
        try {
          if (statSync(full).size > 2_000_000) continue;
          buf = readFileSync(full);
        } catch {
          continue;
        }
        if (isBinary(buf)) continue;
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++)
          if (re.test(lines[i]!)) {
            matches.push({
              path: relative(root, full),
              line: i + 1,
              text: ctx.redactor.text(lines[i]!.slice(0, 300)),
            });
            if (matches.length >= 200) return { matches, truncated: true };
          }
      }
      return { matches, truncated: false };
    },
  }),
];
