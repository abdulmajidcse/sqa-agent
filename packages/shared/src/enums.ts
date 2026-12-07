import { z } from "zod";

export const ENVIRONMENT_KINDS = ["local", "staging", "test", "production", "unknown"] as const;
export const EnvironmentKind = z.enum(ENVIRONMENT_KINDS);
export type EnvironmentKind = z.infer<typeof EnvironmentKind>;

export const AGENT_STATES = [
  "IDLE",
  "UNDERSTANDING_GOAL",
  "CLASSIFYING_ENVIRONMENT",
  "LOADING_PROJECT_KNOWLEDGE",
  "DISCOVERING",
  "PLANNING",
  "EXECUTING",
  "WAITING_FOR_APPROVAL",
  "WAITING_FOR_USER",
  "VERIFYING",
  "INVESTIGATING_FAILURE",
  "RECOVERING",
  "RECONCILING_COVERAGE",
  "GENERATING_REPORT",
  "COMPLETED",
  "CANCELLED",
  "FAILED",
] as const;
export const AgentState = z.enum(AGENT_STATES);
export type AgentState = z.infer<typeof AgentState>;
export const TERMINAL_STATES: readonly AgentState[] = ["COMPLETED", "CANCELLED", "FAILED"];

/**
 * The only result vocabulary. A case without one of these has not been resolved yet. INCONCLUSIVE: the case ran but
 * the tool could not confirm the outcome (not a product failure).
 */
export const CASE_STATUSES = ["PASS", "FAIL", "BLOCKED", "INCONCLUSIVE", "NOT_TESTED", "SKIPPED"] as const;
export const CaseStatus = z.enum(CASE_STATUSES);
export type CaseStatus = z.infer<typeof CaseStatus>;

export const FAILURE_CLASSIFICATIONS = [
  "PRODUCT_DEFECT",
  "AUTOMATION_DEFECT",
  "ENVIRONMENT_FAILURE",
  "TEST_DATA_FAILURE",
  "EXTERNAL_DEPENDENCY_FAILURE",
  "REQUIREMENT_AMBIGUITY",
  "PERMISSION_BLOCKER",
  "UNKNOWN",
] as const;
export const FailureClassification = z.enum(FAILURE_CLASSIFICATIONS);
export type FailureClassification = z.infer<typeof FailureClassification>;

/**
 * What the agent may do on the target, chosen by the user in the composer for each message.
 * - auto: decided by the environment (production-like: read-only; otherwise free except destructive actions). The
 *   fallback for runs without a choice.
 * - read_only: anything that changes data is denied
 * - ask: every change needs the user's approval; destructive ones too
 * - full: changes run without asking; destructive actions still ask
 * - autonomous: nothing asks; every action within the allowed domains runs
 */
export const ACTION_MODES = ["auto", "read_only", "ask", "full", "autonomous"] as const;
export const ActionMode = z.enum(ACTION_MODES);
export type ActionMode = z.infer<typeof ActionMode>;

export const SCOPE_PROFILES = ["smoke", "standard", "comprehensive", "read_only_audit", "custom"] as const;
export const ScopeProfile = z.enum(SCOPE_PROFILES);
export type ScopeProfile = z.infer<typeof ScopeProfile>;

/**
 * What an action can do to the target. The policy engine maps (risk, environment) to a decision.
 * `control` and `test` never touch the target application.
 */
export const RISK_LEVELS = [
  "none",
  "read",
  "input",
  "auth",
  "mutate",
  "upload",
  "download",
  "external",
  /** Runs a command on the user's computer (shell). */
  "execute",
  "destructive",
] as const;
export const RiskLevel = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevel>;

export const PRIORITIES = ["P0", "P1", "P2", "P3"] as const;
export const Priority = z.enum(PRIORITIES);
export type Priority = z.infer<typeof Priority>;

export const SEVERITIES = ["critical", "major", "minor", "trivial"] as const;
export const Severity = z.enum(SEVERITIES);
export type Severity = z.infer<typeof Severity>;

export const Controller = z.enum(["ai", "user"]);
export type Controller = z.infer<typeof Controller>;

export const DISCOVERY_VERIFICATION = [
  "ui_discovered",
  "technical_verified",
  "business_verified",
  "business_unknown",
  "not_executed_policy",
  "external_blocked",
] as const;
export const DiscoveryVerification = z.enum(DISCOVERY_VERIFICATION);
export type DiscoveryVerification = z.infer<typeof DiscoveryVerification>;
