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
}

export const DEFAULT_BUDGETS: Budgets = {
  maxSteps: 250,
  maxModelTurns: 150,
  maxInputTokens: 4_000_000,
  maxOutputTokens: 200_000,
  maxConsecutiveFailures: 6,
  maxIdenticalActions: 3,
  maxRunMs: 45 * 60_000,
  modelTimeoutMs: 180_000,
  maxProviderRetries: 2,
};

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
