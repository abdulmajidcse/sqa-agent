import { readFileSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, normalize, relative } from "node:path";
import { validateReadOnlySql } from "@sqa/agent-core";
import type { PROVIDER_TYPES as GATEWAY_TYPES } from "@sqa/model-gateway";
import type { ActionMode, EnvironmentKind } from "@sqa/shared";
import { dialog, type IpcMainInvokeEvent, ipcMain, shell, type WebContents } from "electron";
import { MAX_ATTACHMENTS } from "../shared/channels";
import { type InvokeChannel, invokeSchemas, type PROVIDER_TYPES } from "../shared/ipc";
import { addressToUrl } from "./address";

import type { AppService } from "./app-service";

/** The IPC schemas list the gateway's provider types; this fails to compile if the two lists drift apart. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _providerTypesInStep: Same<(typeof PROVIDER_TYPES)[number], (typeof GATEWAY_TYPES)[number]> = true;
void _providerTypesInStep;

type Handler = (input: never, e: IpcMainInvokeEvent) => unknown;

/**
 * Registers every invoke channel. A request is rejected unless it comes from the app's own renderer (the main frame of
 * the app window, not a target view), and its payload passes the channel's Zod schema.
 */
export function registerIpc(app: AppService, appContents: () => WebContents | undefined) {
  const handlers: { [C in InvokeChannel]: Handler } = {
    "app:info": () => ({
      version: app.appVersion,
      activeRunId: app.activeRunId ?? null,
      activeRunIds: app.activeRunIds,
    }),
    "projects:list": () => app.repos.projects.list(),
    "projects:create": (i: { name: string; description?: string }) => app.repos.projects.create(i),
    "projects:update": async ({
      projectId,
      ...patch
    }: {
      projectId: string;
      name?: string;
      description?: string;
    }) => {
      const p = await app.repos.projects.update(projectId, patch);
      if (!p) throw new Error("unknown project");
      return p;
    },
    "projects:remove": ({ projectId }: { projectId: string }) => app.deleteProject(projectId),
    // General chats' environment (no site) is internal; the UI shows only target sites.
    "projects:environments": async ({ projectId }: { projectId: string }) =>
      ((await app.repos.projects.get(projectId))?.environments ?? []).filter(
        (e) => e.baseUrl !== "about:blank",
      ),
    "projects:workspace": async ({ projectId }: { projectId: string }) => {
      const p = await app.repos.projects.get(projectId);
      if (!p) throw new Error("unknown project");
      return { workspaceDir: p.workspaceDir, effective: app.workspaceFor(p.workspaceDir) };
    },
    "projects:pickWorkspace": async ({ projectId, clear }: { projectId: string; clear?: boolean }) => {
      if (clear) return app.setWorkspace(projectId, null);
      // e2e tests set SQA_E2E_WORKSPACE_DIR instead of driving the native folder dialog.
      const e2e = process.env.SQA_E2E_WORKSPACE_DIR;
      const r = e2e
        ? { canceled: false, filePaths: [e2e] }
        : await dialog.showOpenDialog({
            title: "Choose a working folder",
            properties: ["openDirectory", "createDirectory"],
          });
      if (r.canceled || !r.filePaths[0]) return null;
      return app.setWorkspace(projectId, r.filePaths[0]);
    },
    "environments:add": (i: Parameters<AppService["repos"]["projects"]["addEnvironment"]>[0]) =>
      app.repos.projects.addEnvironment(i),
    "environments:update": (i: {
      projectId: string;
      environmentId: string;
      name?: string;
      baseUrl?: string;
      kind?: EnvironmentKind;
      allowedDomains?: string[];
      actionMode?: ActionMode;
      credentials?: { username?: string; password?: string };
      clearCredentials?: boolean;
    }) => app.updateEnvironment(i),
    "providers:list": () => app.listProviders(),
    "providers:presets": () => app.providerPresets(),
    "providers:save": (i: Parameters<AppService["repos"]["providers"]["upsert"]>[0]) => app.saveProvider(i),
    "providers:test": ({ id }: { id: string }) => app.testProvider(id),
    "providers:remove": ({ id }: { id: string }) => app.deleteProvider(id),
    "providers:models": (i: Parameters<AppService["providerModels"]>[0]) => app.providerModels(i),
    "tools:get": ({ projectId }: { projectId: string }) => app.repos.toolSettings.get(projectId),
    "tools:set": ({
      projectId,
      enabled,
      disabled,
    }: {
      projectId: string;
      enabled: string[];
      disabled: string[];
    }) => app.repos.toolSettings.set(projectId, { enabled, disabled }),
    "dataSources:list": ({ projectId }: { projectId: string }) => app.repos.dataSources.list(projectId),
    "dataSources:save": async (i: Parameters<AppService["repos"]["dataSources"]["upsert"]>[0]) => {
      // Queries are checked the same way they will be at run time, so a bad one fails when saved.
      for (const q of i.queries) validateReadOnlySql(q.sql);
      return { id: await app.repos.dataSources.upsert(i) };
    },
    "dataSources:remove": async ({ id }: { id: string }) => {
      await app.repos.dataSources.remove(id);
      return { removed: true };
    },
    "knowledge:remove": ({ projectId, documentId }: { projectId: string; documentId: string }) =>
      app.removeKnowledge(projectId, documentId),
    "knowledge:list": ({ projectId }: { projectId: string }) => app.repos.knowledge.documents(projectId),
    "knowledge:ingest": (i: { projectId: string; title?: string; environment?: string | null }) =>
      app.ingestKnowledge(
        i.projectId,
        async () => {
          if (process.env.SQA_E2E_KNOWLEDGE_FILE) return process.env.SQA_E2E_KNOWLEDGE_FILE;
          const r = await dialog.showOpenDialog({
            title: "Add project knowledge",
            properties: ["openFile"],
            filters: [{ name: "Documents", extensions: ["md", "txt", "pdf", "docx", "html"] }],
          });
          return r.canceled ? undefined : r.filePaths[0];
        },
        { title: i.title, environment: i.environment },
      ),
    "knowledge:approve": async ({ projectId, documentId }: { projectId: string; documentId: string }) => {
      await app.approveKnowledge(projectId, documentId);
      return { approved: true };
    },
    "memory:list": ({ projectId }: { projectId: string }) => app.memories(projectId),
    "memory:update": ({
      projectId,
      memoryId,
      ...patch
    }: {
      projectId: string;
      memoryId: string;
      key?: string;
      value?: string;
      confirmed?: boolean;
    }) => app.updateMemory(projectId, memoryId, patch),
    "memory:remove": async ({ projectId, memoryId }: { projectId: string; memoryId: string }) => {
      await app.removeMemory(projectId, memoryId);
      return { removed: true };
    },
    "visual:list": ({ runId }: { runId: string }) => app.visualComparisons(runId),
    "visual:accept": ({ runId, evidenceId }: { runId: string; evidenceId: string }) =>
      app.acceptVisualBaseline(runId, evidenceId),
    "secrets:set": async ({ ref, value }: { ref: string; value: string }) => {
      await app.credentials.set(ref, value);
      return { ref, stored: true };
    },
    "secrets:list": () => app.credentials.list(),
    "attachments:pick": async () => {
      const e2e = process.env.SQA_E2E_ATTACH_FILES;
      const paths = e2e
        ? e2e.split(delimiter)
        : await dialog
            .showOpenDialog({
              title: "Attach files",
              properties: ["openFile", "multiSelections"],
              filters: [
                {
                  name: "Images and documents",
                  extensions: [
                    "png",
                    "jpg",
                    "jpeg",
                    "gif",
                    "webp",
                    "md",
                    "txt",
                    "pdf",
                    "docx",
                    "html",
                    "csv",
                    "json",
                    "xlsx",
                  ],
                },
              ],
            })
            .then((r) => (r.canceled ? [] : r.filePaths));
      return app.attachFiles(
        paths.slice(0, MAX_ATTACHMENTS).map((path) => ({ name: basename(path), data: readFileSync(path) })),
      );
    },
    "attachments:add": ({ files }: { files: { name: string; data: string }[] }) =>
      app.attachFiles(files.map((f) => ({ name: f.name, data: Buffer.from(f.data, "base64") }))),
    "attachments:discard": ({ token }: { token: string }) => app.discardAttachment(token),
    "voice:providers": () => app.voiceProviders(),
    "voice:transcribe": (i: { providerId: string; mimeType: string; data: string; language?: string }) =>
      app.transcribe({ ...i, audio: Buffer.from(i.data, "base64") }),
    "runs:start": (i: Parameters<AppService["startRun"]>[0]) => app.startRun(i),
    "runs:cancel": ({ runId }: { runId: string }) => app.cancelRun(runId),
    "runs:remove": ({ runId }: { runId: string }) => app.deleteRun(runId),
    "runs:list": ({ projectId }: { projectId: string }) => app.repos.runs.listForProject(projectId),
    "runs:detail": async ({ runId }: { runId: string }) => {
      const d = await app.repos.runs.detail(runId);
      if (!d) throw new Error("unknown run");
      return d;
    },
    "runs:resumeInfo": ({ runId }: { runId: string }) => app.resumeInfo(runId),
    "runs:resume": (i: { runId: string; providerId: string; model?: string }) => app.resumeRun(i),
    "runs:discard": ({ runId }: { runId: string }) => app.discardRun(runId),
    "runs:continue": (i: Parameters<AppService["continueRun"]>[0]) => app.continueRun(i),
    "runs:message": (i: Parameters<AppService["sendMessage"]>[0]) => app.sendMessage(i),
    "runs:chat": ({ runId }: { runId: string }) => app.chatHistory(runId),
    "runs:show": ({ runId, projectId }: { runId: string | null; projectId?: string }) =>
      app.showRun(runId, projectId),
    "runs:mode": ({ runId, mode }: { runId: string; mode: ActionMode }) => app.setRunMode(runId, mode),
    "files:search": ({ query }: { query: string }) => app.searchFiles(query),
    "files:attach": ({ token }: { token: string }) => app.attachFound(token),
    "runs:approve": ({
      approvalId,
      decision,
    }: {
      approvalId: string;
      decision: "allow_once" | "reject" | "take_control";
    }) => app.decideApproval(approvalId, decision),
    "control:return": ({ runId, completed, note }: { runId: string; completed: boolean; note?: string }) =>
      app.returnControl(runId, completed, note),
    "browser:bounds": (b: { x: number; y: number; width: number; height: number; visible: boolean }) =>
      app.setBrowserBounds(b),
    "control:credentials": ({
      runId,
      username,
      password,
    }: {
      runId: string;
      username: string;
      password: string;
    }) => app.submitCredentials(runId, username, password),
    "browser:tabs": ({ projectId }: { projectId: string }) => app.browserTabs(projectId),
    "browser:navigate": ({ projectId, address }: { projectId: string; address: string }) => {
      app.userBrowser(projectId).navigate(address);
      return app.browserTabs(projectId);
    },
    "browser:newTab": ({ projectId, address }: { projectId: string; address?: string }) => {
      const b = app.userBrowser(projectId);
      b.newTab(address ? addressToUrl(address) : undefined);
      return b.list();
    },
    "browser:switchTab": ({ projectId, tabId }: { projectId: string; tabId: string }) => {
      app.userBrowser(projectId).switchTab(tabId);
      return app.browserTabs(projectId);
    },
    "browser:closeTab": ({ projectId, tabId }: { projectId: string; tabId: string }) => {
      app.userBrowser(projectId).closeTab(tabId);
      return app.browserTabs(projectId);
    },
    "browser:history": ({
      projectId,
      action,
    }: {
      projectId: string;
      action: "back" | "forward" | "reload" | "stop";
    }) => {
      app.userBrowser(projectId).history(action);
      return app.browserTabs(projectId);
    },
    "reports:open": async ({
      runId,
      format,
    }: {
      runId: string;
      format: "html" | "json" | "junit" | "playwright";
    }) => {
      const d = await app.repos.runs.detail(runId);
      const report = d?.reports.find((r) => r.format === format);
      if (!report) throw new Error("report not generated yet");
      // Paths come from the database, under the app's reports directory; never from the renderer.
      const root = join(app.dataDir, "reports");
      const rel = relative(join(root, runId), normalize(report.storagePath));
      if (!rel || rel.startsWith("..") || isAbsolute(rel))
        throw new Error("report path outside the reports directory");
      // e2e tests set SQA_E2E_NO_SHELL so the OS viewer is not launched; the checks above still run.
      if (process.env.SQA_E2E_NO_SHELL) return { opened: report.storagePath };
      const err = await shell.openPath(report.storagePath);
      if (err) throw new Error(err);
      return { opened: true };
    },
    "reports:export": async ({ runId, format }: { runId: string; format: "pdf" | "docx" | "md" }) => {
      const { name, data } = await app.exportReport(runId, format);
      // e2e tests set SQA_E2E_EXPORT_DIR instead of driving the native save dialog.
      const target = process.env.SQA_E2E_EXPORT_DIR
        ? join(process.env.SQA_E2E_EXPORT_DIR, name)
        : (
            await dialog.showSaveDialog({
              title: "Save report",
              defaultPath: name,
              filters: [
                format === "pdf"
                  ? { name: "PDF", extensions: ["pdf"] }
                  : format === "docx"
                    ? { name: "Word document", extensions: ["docx"] }
                    : { name: "Markdown", extensions: ["md"] },
              ],
            })
          ).filePath;
      if (!target) return { saved: false as const };
      app.writeExport(target, data);
      return {
        saved: true as const,
        name,
        bytes: data.length,
        ...(process.env.SQA_E2E_EXPORT_DIR ? { path: target } : {}),
      };
    },
    "evidence:get": async ({ runId, evidenceId }: { runId: string; evidenceId: string }) => {
      const d = await app.repos.runs.detail(runId);
      const ev = d?.evidence.find((e) => e.id === evidenceId);
      if (!ev) throw new Error("unknown evidence");
      if (!ev.storagePath || ev.mimeType !== "image/png")
        return { id: ev.id, inline: ev.inline ?? null, dataUrl: null };
      // The path comes from the database; it must still resolve inside this run's evidence directory.
      const dir = join(app.dataDir, "evidence", runId);
      const full = normalize(join(dir, ev.storagePath));
      const rel = relative(dir, full);
      if (!rel || rel.startsWith("..") || isAbsolute(rel))
        throw new Error("evidence path outside the run directory");
      return {
        id: ev.id,
        inline: null,
        dataUrl: `data:image/png;base64,${readFileSync(full).toString("base64")}`,
      };
    },
    "diagnostics:get": () => app.diagnostics(),
  };

  for (const channel of Object.keys(handlers) as InvokeChannel[]) {
    ipcMain.handle(channel, async (e, raw: unknown) => {
      const expected = appContents();
      if (!expected || e.sender !== expected || e.senderFrame !== expected.mainFrame)
        throw new Error("IPC from an unexpected sender was rejected");
      const parsed = invokeSchemas[channel].safeParse(raw ?? {});
      if (!parsed.success)
        throw new Error(
          `invalid ${channel} payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      try {
        return await handlers[channel](parsed.data as never, e);
      } catch (error) {
        app.log.warn("ipc handler failed", { channel, error: (error as Error).message });
        throw new Error((error as Error).message);
      }
    });
  }
}
