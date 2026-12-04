import type { ApprovalRequest, UserInputRequest } from "@sqa/agent-core";
import type { AgentState } from "@sqa/shared";

/** Why a chat wants the user. Each becomes a system notification while the app is not in front. */
export type Attention =
  | { kind: "approval"; request: ApprovalRequest }
  | { kind: "input"; request: UserInputRequest }
  | { kind: "dialog"; type: string; message: string }
  | { kind: "ended"; state: AgentState };

const INPUT_TITLES: Record<string, string> = {
  credentials: "The agent needs sign-in details",
  otp: "The agent needs a one-time code",
  captcha: "The agent needs you to solve a CAPTCHA",
  manual_login: "The agent needs you to sign in",
  question: "The agent has a question",
  file_selection: "The agent needs you to choose a file",
  pause: "The agent paused and handed you control",
};

const clip = (s: string, n = 180) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * The notification for an attention event, or null when it is not worth interrupting for. The body names the chat;
 * secrets never reach here (requests and dialogs are already redacted text).
 */
export function attentionNotice(chat: string, a: Attention): { title: string; body: string } | null {
  const where = clip(chat, 80);
  switch (a.kind) {
    case "approval":
      return {
        title: "Approval needed",
        body: `${clip(a.request.requestedAction, 120)} on ${a.request.targetDomain} — ${where}`,
      };
    case "input":
      return {
        title: INPUT_TITLES[a.request.kind] ?? "The agent needs you",
        body: `${clip(a.request.prompt, 140)} — ${where}`,
      };
    case "dialog":
      return {
        title: a.type === "print" ? "The page tried to print" : `The page showed a ${a.type} dialog`,
        body: `${clip(a.message, 120)} — ${where}`,
      };
    case "ended":
      if (a.state === "CANCELLED") return null;
      return {
        title: a.state === "COMPLETED" ? "Chat finished" : "Chat stopped",
        body: where,
      };
  }
}
