import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { AgentMessage, ToolDefinitionForModel } from "@sqa/shared";
import { z } from "zod";

/**
 * QA team: three specialist agents share one run, one browser and one plan. Each model turn belongs to one member; a
 * LangGraph state graph decides who takes the next turn. The graph only routes. Every tool call a member proposes
 * still goes through the runtime's ownership check, registry validation, policy, approvals, budgets and audit log,
 * exactly like a single agent's.
 *
 * - planner: explores the target and turns what it finds (and the brief) into suites and cases.
 * - executor: runs one case at a time in the browser and records deterministic assertions.
 * - reviewer: checks the evidence of each executed case and records its verdict. It alone records results and
 *   finishes the run, so no case is judged by the agent that drove it.
 *
 * Every member is offered the same tool list (tools and system prompt are the cached prefix; a list per member would
 * restart the cache at each handoff). The run state names the member and its tools, and the runtime rejects a call
 * to a tool the member does not own, naming the member that does.
 */
export const AGENT_SETUPS = ["single", "team"] as const;
export const AgentSetup = z.enum(AGENT_SETUPS);
export type AgentSetup = z.infer<typeof AgentSetup>;

export const TEAM_ROLES = ["planner", "executor", "reviewer"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/** Tool names, or `prefix_*` families, each member may call. */
const ROLE_TOOLS: Record<TeamRole, string[]> = {
  planner: [
    "browser_open",
    "browser_inspect",
    "browser_click",
    "browser_hover",
    "browser_scroll",
    "browser_wait",
    "browser_new_tab",
    "browser_switch_tab",
    "browser_close_tab",
    "browser_fill",
    "browser_press",
    "browser_select",
    "test_add_discovery",
    "test_create_suite",
    "test_create_case",
    "test_add_dependency",
    "test_add_transition",
    "knowledge_*",
    "memory_propose",
    "file_list_fixtures",
    "control_request_user_input",
    "web_*",
  ],
  executor: [
    "browser_*",
    "file_*",
    "test_update_case",
    "test_add_step",
    "test_record_assertion",
    "test_record_observation",
    "test_note_created_data",
    "evidence_capture",
    "check_*",
    "api_*",
    "db_*",
    "control_request_user_input",
    "control_request_approval",
    "control_pause",
    "knowledge_get_section",
  ],
  reviewer: [
    "browser_inspect",
    "browser_screenshot",
    "evidence_*",
    "test_record_assertion",
    "test_record_observation",
    "test_record_result",
    "test_mark_blocked",
    "test_mark_not_tested",
    "test_create_case",
    "test_finish",
    "control_complete",
    "knowledge_cite_requirement",
    "knowledge_get_section",
    "memory_propose",
  ],
};

const ROLE_INFO: Record<TeamRole, { label: string; instructions: string }> = {
  planner: {
    label: "Planner",
    instructions:
      "You are the planner of a QA team (planner, executor, reviewer). Explore the target with the browser, record what it can do with test_add_discovery, and build the plan with test_create_suite and test_create_case (one case per item the brief lists, titled with its id). Do not execute cases or record results. When the plan covers the goal, call agent_handoff to the executor with a short note on where to start.",
  },
  executor: {
    label: "Executor",
    instructions:
      "You are the executor of a QA team (planner, executor, reviewer). Take the next case without a result, mark it running with test_update_case, perform its steps in the browser and verify with test_record_assertion. You do not record verdicts: when a case's steps and assertions are done, or it cannot go on, call agent_handoff to the reviewer naming the case and what happened. If the plan is missing something you need, hand off to the planner.",
  },
  reviewer: {
    label: "Reviewer",
    instructions:
      "You are the reviewer of a QA team (planner, executor, reviewer). For each executed case, check its assertions and evidence (evidence_* tools, a fresh browser_inspect) and record the verdict with test_record_result: PASS only with passing deterministic assertions, FAIL with expected versus actual and a classification, BLOCKED with the concrete blocker. Then hand off to the executor for the next case, or to the planner if coverage is missing. When every case has a result, call test_finish and control_complete.",
  },
};

export const roleLabel = (role: TeamRole) => ROLE_INFO[role].label;

export const HANDOFF = "agent_handoff";

export const HandoffInput = z
  .object({
    to: z.enum(TEAM_ROLES),
    note: z.string().min(3).max(2000),
    caseId: z.string().max(100).optional(),
  })
  .strict();
export type HandoffInput = z.infer<typeof HandoffInput>;

const handoffSchema = z.toJSONSchema(HandoffInput, { target: "draft-7", io: "input" }) as Record<
  string,
  unknown
>;
delete handoffSchema.$schema;

/** The team's own tool, offered next to the registry's tools in a team run. Handled by the runtime, not the registry. */
export const HANDOFF_TOOL: ToolDefinitionForModel = {
  name: HANDOFF,
  description:
    "QA team only: hand the next turn to another member (planner, executor or reviewer) with a note on what you did and what they should do next. The note is all they get from you, so name case ids. Make it the last call of your turn.",
  inputSchema: handoffSchema,
};

/** Whether a member may call a tool. Every member may hand off. */
export function owns(role: TeamRole, tool: string): boolean {
  if (tool === HANDOFF) return true;
  return ROLE_TOOLS[role].some((p) => (p.endsWith("*") ? tool.startsWith(p.slice(0, -1)) : p === tool));
}

/** The member that owns a tool another member tried to call, for a rejection that says whom to hand off to. */
export const ownerOf = (tool: string) => TEAM_ROLES.find((r) => owns(r, tool));

/** The `agent` part of the run state: who has the turn, what it does, and what each member may call. */
export function teamContext(role: TeamRole, offered: string[]) {
  const team = TEAM_ROLES.map((r) => ({
    role: r,
    label: ROLE_INFO[r].label,
    tools: offered.filter((t) => owns(r, t)),
  }));
  return {
    role,
    label: ROLE_INFO[role].label,
    instructions: ROLE_INFO[role].instructions,
    tools: team.find((t) => t.role === role)!.tools,
    team,
  };
}

/** What the router sees after a turn. */
export interface TurnOutcome {
  /** The member's handoff, when it called agent_handoff. */
  handoff?: HandoffInput;
  /** Plan totals after the turn. */
  plan: { cases: number; open: number };
}

const TeamState = Annotation.Root({
  role: Annotation<TeamRole>(),
  outcome: Annotation<TurnOutcome>(),
  next: Annotation<TeamRole>(),
});

/**
 * Routing rules, one graph node per member. A handoff wins. Without one the member keeps the turn, except that nobody
 * but the planner can work on an empty plan, and only the reviewer can finish once every case has a result.
 */
const rules: Record<TeamRole, (o: TurnOutcome) => TeamRole> = {
  planner: (o) => o.handoff?.to ?? "planner",
  executor: (o) =>
    o.handoff?.to ?? (o.plan.cases === 0 ? "planner" : o.plan.open === 0 ? "reviewer" : "executor"),
  reviewer: (o) => o.handoff?.to ?? (o.plan.cases === 0 ? "planner" : "reviewer"),
};

/**
 * The team's router: a LangGraph state graph whose start edge goes to the node of the member that just took a turn;
 * that node applies the member's rule and the graph ends with the member for the next turn. Compiled once per run.
 */
export function createTeamRouter() {
  const member = (role: TeamRole) => (s: typeof TeamState.State) => ({ next: rules[role](s.outcome) });
  const compiled = new StateGraph(TeamState)
    .addNode("planner", member("planner"))
    .addNode("executor", member("executor"))
    .addNode("reviewer", member("reviewer"))
    .addConditionalEdges(START, (s) => s.role, [...TEAM_ROLES])
    .addEdge("planner", END)
    .addEdge("executor", END)
    .addEdge("reviewer", END)
    .compile();
  return {
    async next(role: TeamRole, outcome: TurnOutcome): Promise<TeamRole> {
      const out = await compiled.invoke({ role, outcome });
      return out.next;
    },
  };
}

/**
 * The member whose turn it is when a run resumes: the target of the newest handoff in the transcript, else the member
 * that took the newest turn, else the planner.
 */
export function roleFromHistory(messages: AgentMessage[]): TeamRole {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const handoff = m.toolCalls?.findLast((c) => c.name === HANDOFF);
    const parsed = handoff ? HandoffInput.safeParse(handoff.arguments) : undefined;
    if (parsed?.success) return parsed.data.to;
    if (m.agent && (TEAM_ROLES as readonly string[]).includes(m.agent)) return m.agent as TeamRole;
  }
  return "planner";
}
