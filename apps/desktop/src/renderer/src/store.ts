import type { ActionMode, Controller } from "@sqa/shared";
import { create } from "zustand";
import { NO_PROJECT_ID } from "../../shared/channels";
import type { ApprovalRequest, RunUpdate, UserInputRequest } from "./api";

export interface Project {
  id: string;
  name: string;
  description: string;
}
export interface Environment {
  id: string;
  projectId: string;
  name: string;
  baseUrl: string;
  kind: string;
  allowedDomains: string[];
  credentialRefs: Record<string, string>;
  actionMode: string | null;
}
export interface Provider {
  id: string;
  displayName: string;
  type: string;
  model: string;
  baseUrl: string | null;
  apiKeyRef: string | null;
  isDefault: boolean;
}

export type FeedItem =
  | {
      kind: "message";
      role: "assistant" | "system" | "user";
      text: string;
      at: number;
      /** The QA team member that wrote an assistant message. */
      agent?: string;
      /** Names of files and documents sent with the message. */
      attachments?: string[];
    }
  | {
      kind: "tool";
      stepId: string;
      seq: number;
      tool: string;
      target?: string;
      status: string;
      reason?: string;
      error?: string;
      durationMs?: number;
      at: number;
    }
  | { kind: "event"; event: string; payload: unknown; at: number };

export interface Tab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

/** A tab of the user's own browser (`browser:*`), shown when no running chat is on screen. */
export interface UserTab extends Tab {
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
}

const MODE_KEY = "sqa.mode";
const savedMode = (): ActionMode => {
  try {
    const m = localStorage.getItem(MODE_KEY);
    if (m === "autonomous" || m === "full" || m === "ask" || m === "read_only" || m === "auto") return m;
  } catch {}
  return "autonomous";
};
const BROWSER_KEY = "sqa.browserOpen";
const savedBrowserOpen = () => {
  try {
    return localStorage.getItem(BROWSER_KEY) === "1";
  } catch {
    return false;
  }
};
export const rememberBrowserOpen = (open: boolean) => {
  try {
    localStorage.setItem(BROWSER_KEY, open ? "1" : "0");
  } catch {}
};

/** Whether a page address means the agent is working on a site the user would want to watch. */
export const isSiteUrl = (url: string) => /^https?:\/\//i.test(url);

/** One agent, or the QA team (planner, executor, reviewer) for site testing. */
export type AgentSetup = "single" | "team";
const SCREENSHOTS_KEY = "sqa.screenshots";
/** Screenshots as evidence: off unless the user turned them on. */
const savedScreenshots = (): boolean => {
  try {
    return localStorage.getItem(SCREENSHOTS_KEY) === "on";
  } catch {
    return false;
  }
};
export const rememberScreenshots = (on: boolean) => {
  try {
    localStorage.setItem(SCREENSHOTS_KEY, on ? "on" : "off");
  } catch {}
};

export const rememberMode = (m: ActionMode) => {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {}
};

/** One chat: a run and its conversation. Several can be live at once. */
export interface LiveRun {
  runId: string;
  goal: string;
  state: string;
  controller: Controller;
  approval: ApprovalRequest | null;
  userInput: UserInputRequest | null;
  feed: FeedItem[];
  usage: { inputTokens: number; outputTokens: number; steps: number };
  planVersion: number;
  finished: boolean;
  startedAt: number;
  endedAt: number | null;
  url: string;
  tabs: Tab[];
  /** Provider and model this chat runs with; a pick in the composer while it is on screen changes only this chat. */
  selection: { providerId: string; model: string } | null;
  /** One agent or the QA team for this chat; a pick while it is on screen changes only this chat. */
  agents: AgentSetup;
}

/** The chat history the main process rebuilds from a run's event log (`runs:chat`). */
export interface ChatHistory {
  runId: string;
  goal: string;
  state: string;
  finished: boolean;
  startedAt: number;
  endedAt: number | null;
  usage: LiveRun["usage"];
  selection?: LiveRun["selection"];
  agents?: AgentSetup;
  items: FeedItem[];
}

interface Store {
  projects: Project[];
  /** The project on screen; `NO_PROJECT_ID` for chats and browsing without a project. */
  projectId: string;
  environments: Environment[];
  providers: Provider[];
  /**
   * Provider and model for a new chat, picked in the composer; it resets to the default provider's saved model once
   * that chat starts. A chat on screen uses its own `LiveRun.selection` instead.
   */
  selection: { providerId: string; model: string } | null;
  /** Mode the next message runs in, picked in the composer (Auto: no approvals). */
  mode: ActionMode;
  /** Agents for the next new chat, picked in the composer; back to one agent once it starts. A chat on screen uses its own `LiveRun.agents`. */
  agents: AgentSetup;
  /** Capture screenshots as evidence for the next new or continued chat (off by default). */
  screenshots: boolean;
  /** The user's own browser tabs for the current project. */
  browserTabs: UserTab[];
  /**
   * Whether the browser pane is shown. Hidden by default (remembered); it opens by itself when a chat starts working
   * on a site or hands the user control, never for a chat that only talks.
   */
  browserOpen: boolean;
  /** Chats loaded in this window, by run id. */
  chats: Record<string, LiveRun>;
  /** The chat on screen (`chats[viewRunId]`), or null for a new chat. */
  run: LiveRun | null;
  /** Run shown in the chat and detail panels; null is a new, empty chat. */
  viewRunId: string | null;
  selectedCaseId: string | null;
  set(patch: Partial<Omit<Store, "run" | "chats">>): void;
  /** A run that just started (or continued): shows it, keeping its earlier conversation if it was loaded. */
  startLive(
    runId: string,
    goal: string,
    attachments?: string[],
    history?: ChatHistory,
    selection?: LiveRun["selection"],
    agents?: AgentSetup,
  ): void;
  /** Sets one agent or the QA team for the chat on screen, or for the next new chat when none is. */
  pickAgents(agents: AgentSetup): void;
  /** Sets the model for the chat on screen, or for the next new chat when none is. */
  pickModel(selection: { providerId: string; model: string }): void;
  /** Loads an ended or running chat's conversation from the main process and shows it. */
  openChat(history: ChatHistory): void;
  apply(runId: string, u: RunUpdate): void;
}

const MAX_FEED = 2000;
/** Updates that arrive before the renderer knows the chat (runs:start has not returned yet). */
const early = new Map<string, RunUpdate[]>();

const blank = (runId: string, goal: string): LiveRun => ({
  runId,
  goal,
  state: "UNDERSTANDING_GOAL",
  controller: "ai",
  approval: null,
  userInput: null,
  feed: [],
  usage: { inputTokens: 0, outputTokens: 0, steps: 0 },
  planVersion: 0,
  finished: false,
  startedAt: Date.now(),
  endedAt: null,
  url: "",
  tabs: [],
  selection: null,
  agents: "single",
});

const fromHistory = (h: ChatHistory): LiveRun => ({
  ...blank(h.runId, h.goal),
  state: h.state,
  feed: h.items,
  usage: h.usage,
  finished: h.finished,
  startedAt: h.startedAt,
  endedAt: h.endedAt,
  selection: h.selection?.model ? h.selection : null,
  agents: h.agents ?? "single",
});

export const useStore = create<Store>((set, get) => {
  /** Writes chats and keeps `run` pointing at the chat on screen. */
  const put = (chats: Record<string, LiveRun>, viewRunId = get().viewRunId) =>
    set({ chats, viewRunId, run: viewRunId ? (chats[viewRunId] ?? null) : null });

  return {
    projects: [],
    projectId: NO_PROJECT_ID,
    environments: [],
    providers: [],
    selection: null,
    mode: savedMode(),
    agents: "single",
    screenshots: savedScreenshots(),
    browserTabs: [],
    browserOpen: savedBrowserOpen(),
    chats: {},
    run: null,
    viewRunId: null,
    selectedCaseId: null,
    set: (patch) => {
      set(patch);
      if ("viewRunId" in patch) put(get().chats, patch.viewRunId ?? null);
    },
    startLive: (runId, goal, attachments, history, selection, agents) => {
      const prev = history ? fromHistory(history) : get().chats[runId];
      const chat: LiveRun = {
        ...(prev ?? blank(runId, goal)),
        selection: selection ?? prev?.selection ?? null,
        agents: agents ?? prev?.agents ?? "single",
        state: "UNDERSTANDING_GOAL",
        controller: "ai",
        approval: null,
        userInput: null,
        finished: false,
        endedAt: null,
        url: "",
        tabs: [],
      };
      // An empty goal (a resumed run) adds no message.
      if (goal)
        chat.feed = [
          ...chat.feed,
          {
            kind: "message",
            role: "user",
            text: goal,
            at: Date.now(),
            ...(attachments?.length ? { attachments } : {}),
          },
        ];
      set({ selectedCaseId: null });
      put({ ...get().chats, [runId]: chat }, runId);
      for (const u of early.get(runId) ?? []) get().apply(runId, u);
      early.delete(runId);
    },
    pickAgents: (agents) => {
      const run = get().run;
      if (!run) return set({ agents });
      put({ ...get().chats, [run.runId]: { ...run, agents } });
    },
    pickModel: (selection) => {
      const run = get().run;
      if (!run) return set({ selection });
      put({ ...get().chats, [run.runId]: { ...run, selection } });
    },
    openChat: (history) => {
      // A live chat keeps its in-memory state (approvals, tabs); only ended ones are rebuilt from history.
      const live = get().chats[history.runId];
      // A model picked in this chat but not sent yet survives reopening it.
      const chat =
        live && !live.finished
          ? live
          : {
              ...fromHistory(history),
              ...(live?.selection ? { selection: live.selection } : {}),
              ...(live ? { agents: live.agents } : {}),
            };
      set({ selectedCaseId: null });
      put({ ...get().chats, [history.runId]: chat }, history.runId);
    },
    apply: (runId, u) => {
      const run = get().chats[runId];
      if (!run) {
        early.set(runId, [...(early.get(runId) ?? []), u].slice(-500));
        return;
      }
      const next: LiveRun = { ...run };
      const push = (item: FeedItem) => {
        next.feed = [...run.feed, item].slice(-MAX_FEED);
      };
      switch (u.type) {
        case "state":
          next.state = u.state;
          break;
        case "controller":
          next.controller = u.controller;
          if (u.controller === "user" && get().viewRunId === runId) set({ browserOpen: true });
          break;
        case "message":
          push({
            kind: "message",
            role: u.role,
            text: u.text,
            at: Date.now(),
            ...(u.agent ? { agent: u.agent } : {}),
          });
          break;
        case "tool": {
          const idx = run.feed.findIndex((f) => f.kind === "tool" && f.stepId === u.stepId);
          const item: FeedItem = {
            kind: "tool",
            stepId: u.stepId,
            seq: u.seq,
            tool: u.tool,
            target: u.target,
            status: u.status,
            reason: u.reason,
            error: u.error,
            durationMs: u.durationMs,
            at: Date.now(),
          };
          if (idx >= 0) {
            next.feed = [...run.feed];
            const prev = next.feed[idx] as Extract<FeedItem, { kind: "tool" }>;
            next.feed[idx] = {
              ...item,
              reason: item.reason ?? prev.reason,
              target: item.target ?? prev.target,
              at: prev.at,
            };
          } else push(item);
          if (u.status !== "running") next.planVersion++;
          break;
        }
        case "approval":
          next.approval = u.request;
          break;
        case "user_input":
          next.userInput = u.request;
          break;
        case "plan":
          next.planVersion++;
          break;
        case "usage":
          next.usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens, steps: u.steps };
          break;
        case "event":
          if (u.event === "navigated") {
            next.url = (u.payload as { url: string }).url;
            // The first page of a site in the chat on screen opens the browser so the user can watch.
            if (isSiteUrl(next.url) && !isSiteUrl(run.url) && get().viewRunId === runId)
              set({ browserOpen: true });
            break;
          }
          if (u.event === "tabs") {
            next.tabs = (u.payload as { tabs: Tab[] }).tabs;
            next.url = next.tabs.find((t) => t.active)?.url ?? next.url;
            break;
          }
          if (u.event === "run_finished") {
            next.finished = true;
            next.endedAt = Date.now();
            next.planVersion++;
            next.approval = null;
            next.userInput = null;
          }
          push({ kind: "event", event: u.event, payload: u.payload, at: Date.now() });
          break;
      }
      put({ ...get().chats, [runId]: next });
    },
  };
});
