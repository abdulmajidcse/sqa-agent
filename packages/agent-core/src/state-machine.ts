import { type AgentState, TERMINAL_STATES } from "@sqa/shared";

/** Allowed transitions. Anything else is a programming error in the runtime. */
const TRANSITIONS: Record<AgentState, readonly AgentState[]> = {
  IDLE: ["UNDERSTANDING_GOAL", "CANCELLED", "FAILED"],
  UNDERSTANDING_GOAL: ["CLASSIFYING_ENVIRONMENT", "CANCELLED", "FAILED"],
  CLASSIFYING_ENVIRONMENT: ["LOADING_PROJECT_KNOWLEDGE", "CANCELLED", "FAILED"],
  LOADING_PROJECT_KNOWLEDGE: ["DISCOVERING", "CANCELLED", "FAILED"],
  DISCOVERING: [
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "WAITING_FOR_APPROVAL",
    "WAITING_FOR_USER",
    "INVESTIGATING_FAILURE",
    "RECOVERING",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  PLANNING: [
    "DISCOVERING",
    "EXECUTING",
    "VERIFYING",
    "WAITING_FOR_APPROVAL",
    "WAITING_FOR_USER",
    "RECOVERING",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  EXECUTING: [
    "DISCOVERING",
    "PLANNING",
    "VERIFYING",
    "WAITING_FOR_APPROVAL",
    "WAITING_FOR_USER",
    "INVESTIGATING_FAILURE",
    "RECOVERING",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  WAITING_FOR_APPROVAL: [
    "EXECUTING",
    "DISCOVERING",
    "PLANNING",
    "VERIFYING",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  WAITING_FOR_USER: [
    "EXECUTING",
    "DISCOVERING",
    "PLANNING",
    "VERIFYING",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  VERIFYING: [
    "DISCOVERING",
    "PLANNING",
    "EXECUTING",
    "INVESTIGATING_FAILURE",
    "WAITING_FOR_APPROVAL",
    "WAITING_FOR_USER",
    "RECOVERING",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  INVESTIGATING_FAILURE: [
    "DISCOVERING",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "RECOVERING",
    "WAITING_FOR_USER",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  RECOVERING: [
    "DISCOVERING",
    "PLANNING",
    "EXECUTING",
    "VERIFYING",
    "WAITING_FOR_USER",
    "RECONCILING_COVERAGE",
    "CANCELLED",
    "FAILED",
  ],
  RECONCILING_COVERAGE: ["GENERATING_REPORT", "CANCELLED", "FAILED"],
  GENERATING_REPORT: ["COMPLETED", "CANCELLED", "FAILED"],
  COMPLETED: [],
  CANCELLED: [],
  FAILED: [],
};

export class StateMachine {
  private current: AgentState = "IDLE";
  private readonly listeners = new Set<(from: AgentState, to: AgentState) => void>();

  constructor(initial: AgentState = "IDLE") {
    this.current = initial;
  }

  get state() {
    return this.current;
  }

  get terminal() {
    return TERMINAL_STATES.includes(this.current);
  }

  can(to: AgentState) {
    return to === this.current || TRANSITIONS[this.current].includes(to);
  }

  to(next: AgentState) {
    if (next === this.current) return;
    if (!TRANSITIONS[this.current].includes(next))
      throw new Error(`invalid agent state transition ${this.current} → ${next}`);
    const from = this.current;
    this.current = next;
    for (const l of this.listeners) l(from, next);
  }

  /** Terminal transitions are always allowed from a non-terminal state (cancel, fatal error). */
  force(next: "CANCELLED" | "FAILED") {
    if (this.terminal) return;
    const from = this.current;
    this.current = next;
    for (const l of this.listeners) l(from, next);
  }

  on(listener: (from: AgentState, to: AgentState) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** Maps the tool just used to the working state shown in the UI. */
export function stateForTool(tool: string, hasPlan: boolean): AgentState {
  if (tool === "test_record_assertion" || tool === "test_record_result" || tool.startsWith("evidence_"))
    return "VERIFYING";
  if (tool.startsWith("test_")) return "PLANNING";
  if (tool === "browser_inspect" && !hasPlan) return "DISCOVERING";
  if (tool === "test_add_discovery") return "DISCOVERING";
  return hasPlan ? "EXECUTING" : "DISCOVERING";
}
