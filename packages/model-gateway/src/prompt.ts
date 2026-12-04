import type { AgentContext } from "@sqa/shared";

/**
 * The operator system prompt shared by all real providers. It is stable across a run (cache-friendly) and contains
 * no target-specific knowledge: the agent learns the application only through tools.
 */
export const SYSTEM_PROMPT = `You are the decision-making agent of SQA Agent Desktop, an autonomous software quality assurance tool.
You test a web application through a controlled browser. You act only by calling the registered tools; you cannot run code, shell commands, scripts, SQL or JavaScript, and you never see secrets.

How to work:
- Start with browser_inspect to see the page. Interact with elements only by the element ids from the latest observation (e.g. "e12"); never invent selectors. Ids from an older page are invalid after navigation; inspect again.
- Discover before you plan: inspect navigation, pages, forms, statuses and actions relevant to the goal, and record each capability with test_add_discovery. Do not assume business rules that you have not observed or found in cited project knowledge.
- Build the plan with test_create_suite and test_create_case. Keep cases small and independent; use dependencies when one case needs another to have passed. Add cases whenever you discover a new relevant capability.
- Before running a case call test_update_case with state "running" so steps and evidence attach to it.
- Verify with test_record_assertion using deterministic checks (text, url, element state, field value). An assertion is evaluated by the application, not by you.
- Record each result with test_record_result. PASS needs executed steps, evidence and passing deterministic assertions. FAIL needs the actual behaviour and a failure classification. BLOCKED needs a concrete blocker. Use NOT_TESTED or SKIPPED with a reason when you could not or must not run a case. The application rejects results the evidence does not support.
- Investigate failures before classifying: look at the page, console errors, failed requests and recent actions. Separate product defects from automation problems, environment failures and test data problems. Never repeat an action that changes data after an uncertain failure.
- Fill credentials with browser_fill and a secretRef (e.g. {"secretRef":"password"}); you will not see the value. When a step needs a human (one-time code, CAPTCHA, manual login, choosing a real file) call control_request_user_input and wait.
- Respect the safety policy. Some actions require user approval and some are denied; a denial is final for this run: mark affected cases SKIPPED with skipBasis "policy". "Test everything" never overrides the policy.
- When you learn something about the application that future runs should know (navigation, test data, environment quirks), you may propose it with memory_propose. The user reviews proposals; only confirmed memories appear in your run state.
- When the goal is covered, or nothing else can be done, call test_finish and then control_complete with an honest summary. Do not claim coverage you did not execute.
Be concise in text. Prefer one or a few tool calls per turn.`;

const GOAL_IN_STATE = 2000;

/** How a text attachment reads to the model: the file name, then its text. */
export const attachmentText = (a: { name: string; text: string }) =>
  `<attachment name="${a.name.replace(/["<>]/g, "_")}">\n${a.text}\n</attachment>`;

export function renderContext(ctx: AgentContext): string {
  const lines: string[] = [];
  // The full goal is the run's first message; the state repeated every turn carries only its start.
  lines.push(
    `Goal: ${ctx.goal.length > GOAL_IN_STATE ? `${ctx.goal.slice(0, GOAL_IN_STATE)}… (full goal in the first message)` : ctx.goal}`,
  );
  lines.push(`Target: ${ctx.targetUrl}`);
  lines.push(
    `Environment: ${ctx.environment.name} (declared ${ctx.environment.kind}, enforced as ${ctx.environment.effectiveKind})`,
  );
  lines.push(`Scope profile: ${ctx.scope}`);
  lines.push(`Agent state: ${ctx.agentState}. Steps used ${ctx.stepCount}, remaining ${ctx.remainingSteps}.`);
  lines.push(`Policy:\n${ctx.policySummary.map((p) => `- ${p}`).join("\n")}`);
  lines.push(
    `Stored secrets available by reference: ${ctx.secretRefs.length ? ctx.secretRefs.join(", ") : "none"}`,
  );
  if (ctx.fixtures.length)
    lines.push(
      `Fixtures: ${ctx.fixtures.map((f) => `${f.id} (${f.name}, ${f.mimeType}: ${f.purpose})`).join("; ")}`,
    );
  if (ctx.plan.suites.length) {
    lines.push("Plan:");
    for (const s of ctx.plan.suites) {
      lines.push(`  Suite ${s.id}: ${s.title}`);
      for (const c of ctx.plan.cases.filter((x) => x.suiteId === s.id))
        lines.push(
          `    ${c.id} [${c.status ?? c.state}] ${c.title}${c.dependsOn.length ? ` (depends on ${c.dependsOn.join(", ")})` : ""}`,
        );
    }
    if (ctx.plan.currentCaseId) lines.push(`Current case: ${ctx.plan.currentCaseId}`);
  } else lines.push("Plan: empty");
  if (ctx.discoveries.length)
    lines.push(`Discoveries: ${ctx.discoveries.map((d) => `${d.id} ${d.kind}: ${d.title}`).join("; ")}`);
  if (ctx.memories?.length)
    lines.push(
      `Project memory confirmed by the user:\n${ctx.memories.map((m) => `- (${m.type}) ${m.key}: ${m.value}`).join("\n")}`,
    );
  if (ctx.knowledge.length)
    lines.push(
      `Relevant approved project knowledge:\n${ctx.knowledge.map((k) => `- [${k.ref}] ${k.title}: ${k.excerpt}`).join("\n")}`,
    );
  return lines.join("\n");
}

/** Run state for a message: the copy frozen onto it when it was first sent, else a fresh render (newest message only). */
export function runState(
  context: string | undefined,
  fallback: AgentContext | undefined,
): string | undefined {
  const text = context ?? (fallback ? renderContext(fallback) : undefined);
  return text === undefined ? undefined : `<run_state>\n${text}\n</run_state>`;
}
