export const REDACTED = "[REDACTED]";

/** Whole-key matches only, so `inputTokens` or `hasPassword` are not mistaken for secrets. */
const SENSITIVE_KEY =
  /^(pass(word|wd)?|pwd|secret|client[-_]?secret|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|bearer|authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|x-api-key|otp|otp[-_]?code|totp|one[-_]?time[-_]?code|private[-_]?key)$/i;

const SENSITIVE_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/g,
  /\bBasic\s+[A-Za-z0-9+/]+=*/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

/**
 * Holds the exact secret values in play for a run (credential values, OTP codes) so they can be
 * scrubbed from anything leaving the secure executor: model context, logs, evidence and reports.
 */
export class Redactor {
  private readonly secrets = new Set<string>();

  addSecret(value: string | undefined | null): void {
    if (value && value.length >= 3) this.secrets.add(value);
  }

  removeSecret(value: string): void {
    this.secrets.delete(value);
  }

  text(input: string): string {
    let out = input;
    // Longest first so a secret containing another is replaced whole.
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      out = out.split(secret).join(REDACTED);
    }
    for (const pattern of SENSITIVE_PATTERNS) out = out.replace(pattern, REDACTED);
    return out;
  }

  value<T>(input: T): T {
    return this.walk(input, 0) as T;
  }

  private walk(input: unknown, depth: number): unknown {
    if (depth > 20) return "[TRUNCATED]";
    if (typeof input === "string") return this.text(input);
    if (Array.isArray(input)) return input.map((v) => this.walk(v, depth + 1));
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(input)) {
        // Only values that can carry a secret are replaced; flags such as usedSecret: false stay intact.
        const carriesValue = (typeof v === "string" && v !== "") || typeof v === "number";
        out[key] = SENSITIVE_KEY.test(key) && carriesValue ? REDACTED : this.walk(v, depth + 1);
      }
      return out;
    }
    return input;
  }
}

/** Redaction with no run-specific secrets: pattern and key based only. */
export const baseRedactor = new Redactor();
