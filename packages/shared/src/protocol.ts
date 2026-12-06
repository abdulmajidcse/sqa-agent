import { z } from "zod";
import type { AgentState, EnvironmentKind, ScopeProfile } from "./enums";

/** Normalized, provider-neutral model protocol. Every provider adapter translates to and from these types. */

export const ToolCall = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(100),
  arguments: z.unknown(),
  reason: z.string().max(2000).optional(),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const ToolResult = z.object({
  callId: z.string(),
  name: z.string(),
  ok: z.boolean(),
  output: z.unknown().optional(),
  error: z.string().optional(),
});
export type ToolResult = z.infer<typeof ToolResult>;

/**
 * Provider-specific content of an assistant turn, replayed verbatim to the same provider format (e.g. Anthropic
 * thinking blocks with their signatures). Other providers ignore it and use the normalized text and tool calls.
 */
export const ProviderReplay = z.object({ format: z.string(), content: z.array(z.unknown()) });
export type ProviderReplay = z.infer<typeof ProviderReplay>;

/**
 * `context` is the run state rendered when the message was first sent. It is frozen so that history stays
 * append-only: providers that cache prompts (and bind reasoning to the exact prefix) see the same bytes every turn.
 */
/** Image types every supported provider accepts. */
export const ATTACHMENT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/**
 * A file the user attached to the goal or mentioned with `@`. Images travel as base64 and are shown to the model as
 * images; other files are reduced to their (redacted) text before they reach the runtime.
 */
export const Attachment = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    name: z.string().max(300),
    mediaType: z.string().max(200),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("image"),
    name: z.string().max(300),
    mediaType: z.enum(ATTACHMENT_IMAGE_TYPES),
    data: z.string(),
  }),
]);
export type Attachment = z.infer<typeof Attachment>;

export const AgentMessage = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z.string(),
    attachments: z.array(Attachment).optional(),
    context: z.string().optional(),
  }),
  z.object({
    role: z.literal("assistant"),
    text: z.string().optional(),
    toolCalls: z.array(ToolCall).optional(),
    replay: ProviderReplay.optional(),
    /** The QA team member that took this turn (see AgentContext.agent); absent for a single agent. */
    agent: z.string().max(40).optional(),
  }),
  z.object({ role: z.literal("tool"), results: z.array(ToolResult), context: z.string().optional() }),
]);
export type AgentMessage = z.infer<typeof AgentMessage>;

export interface ToolDefinitionForModel {
  name: string;
  description: string;
  /** JSON Schema generated from the tool's Zod input schema. */
  inputSchema: Record<string, unknown>;
}

export interface PlanCaseSummary {
  id: string;
  suiteId: string;
  title: string;
  state: "planned" | "running" | "done";
  status?: string;
  dependsOn: string[];
}

/** Structured run state. Providers render it to text; the mock provider reads it directly. */
export interface AgentContext {
  goal: string;
  targetUrl: string;
  environment: { name: string; kind: EnvironmentKind; effectiveKind: EnvironmentKind };
  scope: ScopeProfile;
  agentState: AgentState;
  policySummary: string[];
  secretRefs: string[];
  fixtures: { id: string; name: string; mimeType: string; purpose: string }[];
  plan: { suites: { id: string; title: string }[]; cases: PlanCaseSummary[]; currentCaseId?: string };
  discoveries: { id: string; kind: string; title: string }[];
  knowledge: { ref: string; title: string; excerpt: string }[];
  /** Facts about the application the user confirmed in earlier runs (e.g. "orders need a manager to approve"). */
  memories?: { type: string; key: string; value: string }[];
  /** Folder the system tools work in, when they are offered. */
  workspace?: string;
  /** The task list in the goal or its files: how many items, and which have no case yet (ids or titles). */
  brief?: { total: number; uncovered: string[] };
  /**
   * In a QA team run: the member taking this turn, what it does, the tools it may call and the whole team (so a member
   * can hand off with `agent_handoff` to the one that owns a tool). Providers render only the role and instructions.
   */
  agent?: {
    role: string;
    label: string;
    instructions: string;
    tools: string[];
    team: { role: string; label: string; tools: string[] }[];
  };
  stepCount: number;
  remainingSteps: number;
}

export interface AgentRequest {
  requestId: string;
  runId: string;
  system: string;
  messages: AgentMessage[];
  tools: ToolDefinitionForModel[];
  context: AgentContext;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export interface AgentContinuation extends AgentRequest {
  previousResponseId?: string;
}

export const Usage = z.object({
  /** All input tokens, including tokens read from or written to a prompt cache. */
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
});
export type Usage = z.infer<typeof Usage>;

const ResponseMeta = {
  providerRequestId: z.string().optional(),
  usage: Usage.optional(),
  replay: ProviderReplay.optional(),
};

export const PlanOperation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create_suite"), title: z.string(), objective: z.string().optional() }),
  z.object({
    op: z.literal("create_case"),
    suiteId: z.string(),
    title: z.string(),
    objective: z.string(),
    expected: z.string(),
  }),
]);
export type PlanOperation = z.infer<typeof PlanOperation>;

export const AgentResponse = z.discriminatedUnion("type", [
  z.object({ type: z.literal("assistant_message"), text: z.string(), ...ResponseMeta }),
  z.object({
    type: z.literal("tool_calls"),
    text: z.string().optional(),
    calls: z.array(ToolCall).min(1).max(20),
    ...ResponseMeta,
  }),
  z.object({
    type: z.literal("test_plan_update"),
    operations: z.array(PlanOperation).min(1),
    ...ResponseMeta,
  }),
  z.object({
    type: z.literal("approval_request"),
    action: z.string(),
    reason: z.string(),
    expectedEffect: z.string(),
    ...ResponseMeta,
  }),
  z.object({
    type: z.literal("user_input_request"),
    kind: z.enum(["otp", "manual_login", "captcha", "file_selection", "question", "other"]),
    prompt: z.string(),
    ...ResponseMeta,
  }),
  z.object({ type: z.literal("completion"), summary: z.string(), ...ResponseMeta }),
  z.object({ type: z.literal("error"), message: z.string(), retryable: z.boolean(), ...ResponseMeta }),
]);
export type AgentResponse = z.infer<typeof AgentResponse>;

export interface ModelCapabilities {
  toolCalling: boolean;
  structuredOutput: boolean;
  vision: boolean;
  imageInput: boolean;
  fileInput: boolean;
  streaming: boolean;
  parallelToolCalls: boolean;
  promptCaching: boolean;
  maxContextTokens: number;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs?: number;
  model?: string;
  error?: string;
}

export interface ModelProvider {
  id: string;
  getCapabilities(): Promise<ModelCapabilities>;
  testConnection(): Promise<ConnectionTestResult>;
  createResponse(request: AgentRequest): Promise<AgentResponse>;
  continueResponse(request: AgentContinuation): Promise<AgentResponse>;
  cancel?(requestId: string): Promise<void>;
}

/** Reserved for agent SDKs that run their own loop (e.g. a future Claude Agent SDK bridge). Not a ModelProvider. */
export interface ExternalAgent {
  id: string;
  describe(): Promise<{ name: string; version?: string }>;
  /** Tools are still executed by this app through the registry; the external agent only proposes calls. */
  run(request: AgentRequest, onToolCall: (call: ToolCall) => Promise<ToolResult>): Promise<AgentResponse>;
}
