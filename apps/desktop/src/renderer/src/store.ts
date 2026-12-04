import type { Controller } from "@sqa/shared";
import { create } from "zustand";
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
      /** Names of files and documents sent with the goal. */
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
}

interface Store {
  projects: Project[];
  projectId: string | null;
  environments: Environment[];
  providers: Provider[];
  /** Provider and model the next run uses, picked in the composer. The model defaults to the provider's saved one. */
  selection: { providerId: string; model: string } | null;
  run: LiveRun | null;
  /** Run shown in the detail panels (the live one, or one picked from history). */
  viewRunId: string | null;
  selectedCaseId: string | null;
  set(patch: Partial<Store>): void;
  startLive(runId: string, goal: string, attachments?: string[]): void;
  apply(runId: string, u: RunUpdate): void;
}

const MAX_FEED = 2000;
/** Updates that arrive before runs:start returns are kept until the renderer knows the run id. */
const early = new Map<string, RunUpdate[]>();

export const useStore = create<Store>((set, get) => ({
  projects: [],
  projectId: null,
  environments: [],
  providers: [],
  selection: null,
  run: null,
  viewRunId: null,
  selectedCaseId: null,
  set: (patch) => set(patch),
  startLive: (runId, goal, attachments) => {
    set({
      viewRunId: runId,
      selectedCaseId: null,
      run: {
        runId,
        goal,
        state: "UNDERSTANDING_GOAL",
        controller: "ai",
        approval: null,
        userInput: null,
        feed: [
          {
            kind: "message",
            role: "user",
            text: goal,
            at: Date.now(),
            ...(attachments?.length ? { attachments } : {}),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0, steps: 0 },
        planVersion: 0,
        finished: false,
        startedAt: Date.now(),
        endedAt: null,
        url: "",
        tabs: [],
      },
    });
    for (const u of early.get(runId) ?? []) get().apply(runId, u);
    early.clear();
  },
  apply: (runId, u) => {
    const run = get().run;
    if (!run || run.runId !== runId) {
      if (!run || run.finished) early.set(runId, [...(early.get(runId) ?? []), u].slice(-500));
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
        break;
      case "message":
        push({ kind: "message", role: u.role, text: u.text, at: Date.now() });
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
        }
        push({ kind: "event", event: u.event, payload: u.payload, at: Date.now() });
        break;
    }
    set({ run: next });
  },
}));
