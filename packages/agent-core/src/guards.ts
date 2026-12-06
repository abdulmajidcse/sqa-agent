import { stableStringify } from "@sqa/shared";

export interface Budgets {
  maxSteps: number;
  maxModelTurns: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxConsecutiveFailures: number;
  maxIdenticalActions: number;
  maxRunMs: number;
  modelTimeoutMs: number;
  maxProviderRetries: number;
  /** A tool call that takes longer fails, so a hung page or capture cannot stall the run. Not for human waits. */
  toolTimeoutMs: number;
  /** Model turns the agent gets after a limit is reached to record results and finish with a summary. */
  wrapUpTurns: number;
  /** History beyond the first message is compacted into a summary when it grows past this many characters. */
  compactAtChars: number;
  /**
   * How many times a run that still has open cases, and made progress, continues by itself past a step, turn or token
   * limit (each time with a fresh allowance and compacted history), so a full QA pass finishes in one go.
   */
  maxExtensions: number;
}

/**
 * Limits per allowance. A full QA pass can take hundreds of steps: while cases are open and the run makes progress it
 * continues past a step, turn or token limit with a fresh allowance (`maxExtensions`). Otherwise reaching one does not
 * cut the run off; the agent gets a few turns to wrap up and report. Input tokens count what they cost: a prompt-cache
 * read counts a tenth of a token (`billedInput`).
 */
export const DEFAULT_BUDGETS: Budgets = {
  maxSteps: 1000,
  maxModelTurns: 800,
  maxInputTokens: 60_000_000,
  maxOutputTokens: 2_000_000,
  maxConsecutiveFailures: 6,
  maxIdenticalActions: 3,
  maxRunMs: 4 * 60 * 60_000,
  modelTimeoutMs: 300_000,
  maxProviderRetries: 5,
  toolTimeoutMs: 120_000,
  wrapUpTurns: 6,
  // About 40k tokens: each turn resends the history, so a smaller history is cheaper and faster on every turn.
  compactAtChars: 160_000,
  maxExtensions: 8,
};

/** Input tokens weighted by price: cache reads cost about a tenth of uncached input on Anthropic and OpenAI. */
export function billedInput(usage: { inputTokens: number; cacheReadTokens?: number }) {
  const read = usage.cacheReadTokens ?? 0;
  return Math.max(0, usage.inputTokens - read) + Math.ceil(read / 10);
}

/** Key identifying "the same action on the same page": tool + arguments + URL. */
export function actionKey(tool: string, args: unknown, url: string) {
  return `${tool}|${stableStringify(args)}|${url}`;
}

/**
 * Detects the agent repeating itself: the same action on an unchanged page too often, or a short cycle of actions
 * (A,B,A,B…) without any new result being recorded.
 */
export class LoopDetector {
  private readonly counts = new Map<string, number>();
  private readonly recent: string[] = [];

  constructor(private readonly maxIdentical: number) {}

  /** Call when the run makes progress (a result, assertion, discovery or a new page). */
  progress() {
    this.counts.clear();
    this.recent.length = 0;
  }

  /** Returns a reason when the action would be a loop. Does not record it. */
  check(key: string): string | undefined {
    const n = this.counts.get(key) ?? 0;
    if (n >= this.maxIdentical)
      return `the same action was already attempted ${n} times on this page without progress`;
    const seq = [...this.recent, key];
    for (const period of [2, 3]) {
      if (seq.length >= period * 3) {
        const tail = seq.slice(-period * 3);
        const pattern = tail.slice(0, period).join("\n");
        if (tail.slice(period).join("\n") === `${pattern}\n${pattern}`)
          return `a cycle of ${period} actions repeated three times without progress`;
      }
    }
    return undefined;
  }

  record(key: string) {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    this.recent.push(key);
    if (this.recent.length > 12) this.recent.shift();
  }
}
