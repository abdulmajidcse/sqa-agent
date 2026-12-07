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

/** Web addresses written in text the user gave (their message, attached brief files), in order, without duplicates. */
export function briefUrls(texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts)
    for (const m of t.matchAll(/https?:\/\/[^\s<>"'`)\]]+/gi)) {
      const raw = m[0].replace(/[.,;:!?*]+$/, "");
      try {
        const u = new URL(raw);
        if (u.protocol !== "http:" && u.protocol !== "https:") continue;
        u.hash = "";
        const s = u.toString();
        if (!out.includes(s)) out.push(s);
      } catch {}
    }
  return out;
}

/** The hosts of `briefUrls`, lower-cased, in order. */
export function briefHosts(texts: string[]): string[] {
  return [...new Set(briefUrls(texts).map((u) => new URL(u).hostname.toLowerCase()))];
}

/** The most production-like kind among several URLs (unknown counts as production), so a mixed brief stays safe. */
export function strictestKind(urls: string[]): EnvironmentKind {
  let kind: EnvironmentKind = "local";
  for (const u of urls) {
    const k = classifyUrl(u).kind;
    if (strictness(k) > strictness(kind)) kind = k;
  }
  return kind;
}

/** The environment the composer's message points at: where the run starts and which hosts it may visit. */
export interface BriefTarget {
  baseUrl: string;
  name: string;
  kind: EnvironmentKind;
  allowedDomains: string[];
}

/**
 * Every web address the user wrote (their message, then attached brief files) is a host the run may visit; the first
 * is where it starts. The kind is the most production-like of them. Hosts the agent finds while browsing are never
 * added here: only what the user wrote.
 */
export function briefTarget(texts: string[]): BriefTarget | undefined {
  const urls = briefUrls(texts);
  const first = urls[0];
  if (!first) return undefined;
  const hosts = [...new Set(urls.map((u) => new URL(u).hostname.toLowerCase()))];
  return { baseUrl: first, name: hosts[0]!, kind: strictestKind(urls), allowedDomains: hosts };
}

/**
 * How an existing environment changes for a new brief: the start address follows the brief, and the hosts it names are
 * added to the ones already allowed (never widened to "*"). The kind is recomputed over every allowed host, so adding
 * a production host makes the environment production.
 */
export function repoint(
  existing: { baseUrl: string; allowedDomains: string[] },
  next: BriefTarget,
): { baseUrl: string; name: string; kind: EnvironmentKind; allowedDomains: string[] } {
  const allowedDomains = [
    ...new Set([...existing.allowedDomains.filter((d) => d !== "*"), ...next.allowedDomains]),
  ];
  return {
    baseUrl: next.baseUrl,
    name: next.name,
    kind: strictestKind(allowedDomains.map((h) => `http://${h}/`)),
    allowedDomains,
  };
}
