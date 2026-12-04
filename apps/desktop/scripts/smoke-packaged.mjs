// Launches the packaged app (`pnpm package:dir`) with a temp data dir and checks it stays up and migrates its database.
// Playwright can't drive the packaged build: its fuses refuse --inspect and --remote-debugging-port.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const bin = {
  darwin: `dist/mac-${process.arch}/SQA Agent Desktop.app/Contents/MacOS/SQA Agent Desktop`,
  linux: "dist/linux-unpacked/sqa-agent-desktop",
  win32: "dist/win-unpacked/SQA Agent Desktop.exe",
}[process.platform];
const exe = join(import.meta.dirname, "..", bin);
if (!existsSync(exe)) throw new Error(`no packaged app at ${exe}; run pnpm package:dir`);

const dataDir = mkdtempSync(join(tmpdir(), "sqa-smoke-"));
const child = spawn(exe, [], { env: { ...process.env, SQA_DATA_DIR: dataDir }, stdio: "ignore" });
let exited = null;
child.on("exit", (code, signal) => (exited = { code, signal }));
try {
  let tables = [];
  for (let i = 0; i < 40 && !exited; i++) {
    await sleep(500);
    if (!existsSync(join(dataDir, "app.db"))) continue;
    const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
    tables = db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name);
    db.close();
    if (tables.includes("projects")) break;
  }
  if (exited) throw new Error(`packaged app exited early: ${JSON.stringify(exited)}`);
  if (!tables.includes("projects")) throw new Error(`database not migrated; tables: ${tables.join(", ")}`);
  await sleep(2000);
  if (exited) throw new Error(`packaged app exited after start: ${JSON.stringify(exited)}`);
  console.log(`packaged app OK: running, ${tables.length} tables migrated`);
} finally {
  child.kill();
  await sleep(500);
  rmSync(dataDir, { recursive: true, force: true });
}
