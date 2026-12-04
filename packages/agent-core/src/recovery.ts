import { AgentMessage } from "@sqa/shared";
import type { Repositories } from "@sqa/storage";
import { type CaseRecord, type DiscoveryRecord, type SuiteRecord, TestPlan } from "@sqa/test-domain";

/**
 * Rebuilds what a resumed run needs from persistence: the plan (tables are the projection of the event log), a
 * compact transcript for the model, and whether the last step was a mutation whose outcome is unknown.
 */
export async function loadRecoveryState(repos: Repositories, runId: string) {
  const detail = await repos.runs.detail(runId);
  if (!detail) throw new Error(`unknown run ${runId}`);
  const plan = TestPlan.restore(
    detail.suites.map(
      (s) => ({ id: s.id, title: s.title, objective: s.objective, ordinal: s.ordinal }) satisfies SuiteRecord,
    ),
    detail.cases.map(
      (c) =>
        ({
          ...c,
          priority: c.priority as CaseRecord["priority"],
          severity: c.severity as CaseRecord["severity"],
          status: c.status as CaseRecord["status"],
          failureClassification: c.failureClassification as CaseRecord["failureClassification"],
        }) satisfies CaseRecord,
    ),
  );
  const running = detail.cases.find((c) => c.startedAt && !c.status);
  if (running) plan.currentCaseId = running.id;
  const discoveries: DiscoveryRecord[] = detail.discoveries.map((d) => ({
    id: d.id,
    kind: d.kind,
    title: d.title,
    verification: d.verification,
    coveredByCaseIds: d.coveredByCaseIds,
  }));
  const last = detail.steps.at(-1);
  const unresolvedMutation =
    last &&
    last.ok === null &&
    last.policyDecision !== "deny" &&
    ["mutate", "upload", "destructive", "external", "execute"].includes(last.risk)
      ? { tool: last.tool, args: last.arguments }
      : undefined;
  // Prefer the checkpointed transcript, so the model continues with the history it had. Older runs without
  // checkpoints get a compact summary of their steps instead.
  const checkpoints = await repos.events.byType(runId, "transcript");
  // A compacted history is written whole with `reset`, replacing the checkpoints before it.
  let restored: unknown[] = [];
  for (const e of checkpoints) {
    const p = e.payload as { messages?: unknown[]; reset?: boolean };
    if (p.reset) restored = [];
    restored.push(...(p.messages ?? []));
  }
  const parsed = restored.map((m) => AgentMessage.safeParse(m));
  const messages: AgentMessage[] =
    parsed.length && parsed.every((p) => p.success)
      ? dropDanglingToolCalls(parsed.map((p) => p.data!))
      : [
          { role: "user", content: detail.goal },
          {
            role: "user",
            content: `Resuming an interrupted run. ${detail.steps.length} steps were executed. Recent steps:\n${detail.steps
              .slice(-10)
              .map(
                (s) =>
                  `#${s.seq} ${s.tool} ${s.ok === null ? "(outcome unknown)" : s.ok ? "ok" : `failed: ${s.error}`}`,
              )
              .join("\n")}`,
          },
        ];
  return { detail, plan, discoveries, messages, stepSeq: detail.steps.length, unresolvedMutation };
}

/**
 * A crash between the model's tool calls and their results leaves calls without results, which providers reject.
 * Those calls are answered with an explicit "outcome unknown" result, so the model sees that they may have run.
 */
function dropDanglingToolCalls(messages: AgentMessage[]): AgentMessage[] {
  const last = messages.at(-1);
  if (last?.role !== "assistant" || !last.toolCalls?.length) return messages;
  return [
    ...messages,
    {
      role: "tool",
      results: last.toolCalls.map((c) => ({
        callId: c.id,
        name: c.name,
        ok: false,
        error: "interrupted: the application stopped; this call may or may not have run",
      })),
    },
  ];
}
