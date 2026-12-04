import type { EnvironmentKind } from "@sqa/shared";

export interface EnvironmentClassification {
  /** What the URL looks like. */
  detected: EnvironmentKind;
  /** What the policy engine enforces. Unknown is treated as production. */
  effective: EnvironmentKind;
  reasons: string[];
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
const STAGING = /(^|[.-])(stag(e|ing)?|uat|preprod|pre-prod|qa)([.-]|$)/i;
const TEST = /(^|[.-])(test|testing|sandbox|dev|development)([.-]|$)/i;

function isPrivateIp(host: string): boolean {
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function classifyUrl(url: string): { kind: EnvironmentKind; reason: string } {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return { kind: "unknown", reason: "URL could not be parsed" };
  }
  if (
    LOCAL_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".test")
  )
    return { kind: "local", reason: `host ${host} is a loopback or local-only name` };
  if (isPrivateIp(host)) return { kind: "local", reason: `host ${host} is a private network address` };
  if (STAGING.test(host)) return { kind: "staging", reason: `host ${host} contains a staging marker` };
  if (TEST.test(host)) return { kind: "test", reason: `host ${host} contains a test marker` };
  return { kind: "unknown", reason: `host ${host} has no non-production marker` };
}

/**
 * Combines the user's declaration with URL detection. The stricter wins: a user may not declare a public host as
 * local, and a URL that looks like staging still runs as production if the user says it is production.
 */
export function classifyEnvironment(url: string, declared?: EnvironmentKind): EnvironmentClassification {
  const detected = classifyUrl(url);
  const reasons = [detected.reason];
  let effective: EnvironmentKind = detected.kind;
  if (declared && declared !== "unknown") {
    if (strictness(declared) >= strictness(detected.kind)) {
      effective = declared;
      reasons.push(`declared as ${declared}`);
    } else {
      reasons.push(
        `declared as ${declared}, but the URL looks ${detected.kind}; the stricter classification applies`,
      );
    }
  }
  if (effective === "unknown") {
    reasons.push("unknown environments are treated as production");
    effective = "production";
  }
  return { detected: detected.kind, effective, reasons };
}

function strictness(kind: EnvironmentKind): number {
  return { local: 0, test: 1, staging: 2, production: 3, unknown: 3 }[kind];
}

export function isProductionLike(kind: EnvironmentKind): boolean {
  return kind === "production" || kind === "unknown";
}
