import type { ActionMode, EnvironmentKind, RiskLevel } from "@sqa/shared";
import { isProductionLike } from "./environment";

export type PolicyDecisionKind = "allow" | "require_approval" | "deny";

export interface PolicyDecision {
  decision: PolicyDecisionKind;
  reason: string;
  rule: string;
}

export interface ActionDescriptor {
  tool: string;
  risk: RiskLevel;
  /** Hostname of the page or URL the action targets. */
  targetHost?: string;
  /** Accessible name / label of the target element, used for mutation intent detection. */
  targetLabel?: string;
  /** Form action URL and method if the action submits a form. */
  submitsForm?: { method: string; action: string };
  /** True when the record the action touches was created by this run or carries an approved QA prefix. */
  ownedTestRecord?: boolean;
}

export interface PolicyConfig {
  environment: EnvironmentKind;
  allowedDomains: string[];
  /** Tool names the project has explicitly disabled. */
  disabledTools?: string[];
  /** What the user allows the agent to do. "auto" (the default) decides from the environment. */
  mode?: ActionMode;
  /** Allow-once approvals already granted, keyed by action key. Consumed by the runtime. */
}

/** Label patterns for actions whose effect is destructive or irreversible regardless of the tool used. */
const DESTRUCTIVE_LABEL =
  /\b(delete|remove|destroy|purge|erase|wipe|terminate|cancel (order|subscription|account)|refund|void|chargeback|revoke|deactivate|close account|publish|go live|send to courier|dispatch|ship now|transfer funds|pay now|grant (admin|role)|make admin|change role|permissions?)\b/i;
/** Label patterns that suggest a state change but are not destructive by themselves. */
const MUTATING_LABEL =
  /\b(save|submit|create|add|new|update|edit|confirm|approve|reject|mark as|change status|apply|place order|checkout|send|invite|import|upload|assign|move to|complete|archive|restore|enable|disable)\b/i;
const SAFE_SUBMIT_LABEL = /\b(search|filter|find|go|sign ?in|log ?in|continue|next|verify|apply filters?)\b/i;

export function labelIntent(label: string | undefined): "destructive" | "mutating" | "neutral" {
  if (!label) return "neutral";
  if (DESTRUCTIVE_LABEL.test(label)) return "destructive";
  if (SAFE_SUBMIT_LABEL.test(label) && !MUTATING_LABEL.test(label.replace(SAFE_SUBMIT_LABEL, "")))
    return "neutral";
  if (MUTATING_LABEL.test(label)) return "mutating";
  return "neutral";
}

export function hostAllowed(host: string | undefined, allowedDomains: string[]): boolean {
  if (!host) return true;
  // "*" allows any site: general chats that browse the web rather than test one application.
  if (allowedDomains.includes("*")) return true;
  const h = host.toLowerCase();
  return allowedDomains.some((d) => {
    const domain = d.toLowerCase().replace(/^\*\./, "");
    return h === domain || h.endsWith(`.${domain}`);
  });
}

/**
 * Effective risk of an action: the tool's declared risk, raised by what the target element says it does.
 * A click is "read" until its label or the form it submits says otherwise.
 */
export function effectiveRisk(action: ActionDescriptor): RiskLevel {
  let risk = action.risk;
  const intent = labelIntent(action.targetLabel);
  if (intent === "destructive") return "destructive";
  if (action.submitsForm && action.submitsForm.method.toUpperCase() !== "GET" && risk === "read")
    risk = "mutate";
  if (intent === "mutating" && (risk === "read" || risk === "input")) risk = "mutate";
  return risk;
}

/** The mode a run enforces: "auto" becomes read-only on production-like targets and full elsewhere. */
export function resolveMode(
  mode: ActionMode | undefined,
  environment: EnvironmentKind,
): Exclude<ActionMode, "auto"> {
  if (mode && mode !== "auto") return mode;
  return isProductionLike(environment) ? "read_only" : "full";
}

/**
 * The decision table. Reads are always allowed within the allowed domains; what happens to changes depends on the
 * action mode the user chose:
 * - read_only: changes, uploads, integrations and destructive actions are denied (signing in and typing are not)
 * - ask: every change, upload, download, integration and destructive action needs approval
 * - full: changes run without asking; destructive actions and commands on the user's computer still need approval
 * - autonomous: nothing needs approval (the domain allow-list and disabled tools still apply)
 * Without a mode ("auto"), non-production environments behave like full, and production-like environments ask for
 * changes and deny destructive actions unless the record is owned by the test run.
 */
export function decide(action: ActionDescriptor, config: PolicyConfig): PolicyDecision {
  if (config.disabledTools?.includes(action.tool))
    return { decision: "deny", reason: `${action.tool} is disabled for this project`, rule: "tool.disabled" };

  if (action.targetHost && !hostAllowed(action.targetHost, config.allowedDomains))
    return {
      decision: "deny",
      reason: `${action.targetHost} is not in the environment's allowed domains`,
      rule: "domain.not_allowed",
    };

  const risk = effectiveRisk(action);
  const prod = isProductionLike(config.environment);

  if (risk === "none" || risk === "read")
    return { decision: "allow", reason: "read-only action", rule: "risk.read" };

  const mode = config.mode && config.mode !== "auto" ? config.mode : null;
  if (mode && (risk === "input" || risk === "auth"))
    return {
      decision: "allow",
      reason: "typing and signing in do not change data by themselves",
      rule: "mode.input",
    };
  if (mode === "read_only")
    return risk === "download"
      ? {
          decision: "require_approval",
          reason: "download in read-only mode",
          rule: "mode.read_only.download",
        }
      : {
          decision: "deny",
          reason: `read-only mode: ${risk} actions are not executed`,
          rule: "mode.read_only",
        };
  if (mode === "ask")
    return {
      decision: "require_approval",
      reason: `${risk} action needs approval`,
      rule: `mode.ask.${risk}`,
    };
  if (mode === "autonomous")
    return {
      decision: "allow",
      reason: `${risk} action allowed in autonomous mode`,
      rule: "mode.autonomous",
    };
  if (mode === "full")
    return risk === "destructive"
      ? { decision: "require_approval", reason: "destructive action", rule: "mode.full.destructive" }
      : risk === "execute"
        ? {
            decision: "require_approval",
            reason: "runs a command on your computer",
            rule: "mode.full.execute",
          }
        : { decision: "allow", reason: `${risk} action allowed in full-access mode`, rule: "mode.full" };

  if (risk === "execute")
    return { decision: "require_approval", reason: "runs a command on your computer", rule: "auto.execute" };
  if (!prod) {
    if (risk === "destructive")
      return {
        decision: "require_approval",
        reason: `destructive action in ${config.environment}`,
        rule: "nonprod.destructive",
      };
    return {
      decision: "allow",
      reason: `${risk} action allowed in ${config.environment}`,
      rule: "nonprod.allow",
    };
  }

  switch (risk) {
    case "input":
    case "auth":
      return {
        decision: "allow",
        reason: "typing and signing in do not change data by themselves",
        rule: "prod.input",
      };
    case "destructive":
      if (action.ownedTestRecord)
        return {
          decision: "require_approval",
          reason: "destructive action on a record owned by this test run",
          rule: "prod.destructive.owned",
        };
      return {
        decision: "deny",
        reason: "destructive or irreversible action on production data is denied by default",
        rule: "prod.destructive",
      };
    case "mutate":
    case "upload":
    case "download":
    case "external":
      return { decision: "require_approval", reason: `${risk} action in production`, rule: `prod.${risk}` };
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface NetworkGuardDecision {
  block: boolean;
  reason: string;
}

/**
 * Network-level backstop. In production-like environments every request that is not GET/HEAD/OPTIONS is blocked
 * unless an approved action opened a mutation window. This catches mutations the label heuristic missed.
 */
export function decideRequest(
  request: { method: string; url: string },
  config: PolicyConfig & { mutationWindowOpen: boolean; loginWindowOpen: boolean; userInControl?: boolean },
): NetworkGuardDecision {
  let host: string;
  try {
    host = new URL(request.url).hostname;
  } catch {
    return { block: false, reason: "non-http request" };
  }
  const method = request.method.toUpperCase();
  if (!guardActive(config.mode, config.environment)) return { block: false, reason: "guard off" };
  if (SAFE_METHODS.has(method)) return { block: false, reason: "safe method" };
  if (!hostAllowed(host, config.allowedDomains))
    return { block: true, reason: `${method} to non-allowed host ${host} blocked in production` };
  // The guard constrains the agent. While a human holds the browser, what they submit is their own decision.
  if (config.userInControl) return { block: false, reason: "user in control" };
  if (config.mutationWindowOpen) return { block: false, reason: "approved mutation window" };
  if (config.loginWindowOpen) return { block: false, reason: "authentication window" };
  return { block: true, reason: `${method} blocked in production without an approved action` };
}

/**
 * Whether the network guard runs. It backs up read-only and ask modes everywhere, and production-like targets in
 * auto mode. Full access turns it off: the user chose to let the agent change data.
 */
export function guardActive(mode: ActionMode | undefined, environment: EnvironmentKind): boolean {
  if (mode === "full" || mode === "autonomous") return false;
  if (mode === "read_only" || mode === "ask") return true;
  return isProductionLike(environment);
}
