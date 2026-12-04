import type { ApprovalRequest, RunUpdate, UserInputRequest } from "@sqa/agent-core";
import type { EventChannel, InvokeChannel, InvokeInput } from "../../shared/ipc";

interface Bridge {
  invoke(channel: InvokeChannel, payload?: unknown): Promise<unknown>;
  on(channel: EventChannel, listener: (payload: unknown) => void): () => void;
}

declare global {
  interface Window {
    sqa: Bridge;
  }
}

/** Typed wrapper over the preload bridge. Results are typed loosely; main is the source of truth. */
export function call<T = unknown, C extends InvokeChannel = InvokeChannel>(
  channel: C,
  payload?: InvokeInput<C>,
): Promise<T> {
  return window.sqa.invoke(channel, payload) as Promise<T>;
}

export function onRunUpdate(listener: (runId: string, update: RunUpdate) => void) {
  return window.sqa.on("run:update", (p) => {
    const { runId, update } = p as { runId: string; update: RunUpdate };
    listener(runId, update);
  });
}

export function onBrowserUpdate(listener: (projectId: string, tabs: unknown[]) => void) {
  return window.sqa.on("browser:update", (p) => {
    const { projectId, tabs } = p as { projectId: string; tabs: unknown[] };
    listener(projectId, tabs);
  });
}

/** A system notification was clicked: show that chat. */
export function onFocusChat(listener: (runId: string) => void) {
  return window.sqa.on("app:focusChat", (p) => listener((p as { runId: string }).runId));
}

export type { ApprovalRequest, RunUpdate, UserInputRequest };
