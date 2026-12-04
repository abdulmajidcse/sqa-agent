import type { EnvironmentKind, RiskLevel, ToolCall, ToolDefinitionForModel } from "@sqa/shared";
import { z } from "zod";

export type ToolCategory =
  | "browser"
  | "test"
  | "evidence"
  | "file"
  | "control"
  | "knowledge"
  | "api"
  | "quality"
  /** Web search and page reading, outside the target's browser. */
  | "web"
  /** Shell commands and files on the user's computer. */
  | "system";

export type ApprovalBehavior =
  /** The policy engine decides from risk and environment. */
  | "policy"
  /** Always ask the user, regardless of environment. */
  | "always"
  /** Never needs approval (no effect on the target). */
  | "never";

export interface ToolDefinition<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
  Ctx = unknown,
> {
  name: string;
  description: string;
  category: ToolCategory;
  input: I;
  output: O;
  risk: RiskLevel;
  /** Environments the tool may run in at all. */
  environments: readonly EnvironmentKind[] | "all";
  approval: ApprovalBehavior;
  /** Disabled tools are not offered to the model and cannot be called. */
  enabledByDefault: boolean;
  /** Mutating tools get an action id and are never retried automatically. */
  mutating: boolean;
  audit: { category: string; recordsArguments: boolean };
  handler: (input: z.infer<I>, ctx: Ctx) => Promise<z.infer<O>>;
}

export type AnyTool<Ctx> = ToolDefinition<z.ZodType, z.ZodType, Ctx>;

export function defineTool<I extends z.ZodType, O extends z.ZodType, Ctx>(
  def: ToolDefinition<I, O, Ctx>,
): ToolDefinition<I, O, Ctx> {
  return def;
}

export type ValidatedCall<Ctx> =
  | { ok: true; tool: AnyTool<Ctx>; input: unknown; call: ToolCall }
  | { ok: false; call: ToolCall; error: string };

export class ToolRegistry<Ctx> {
  private readonly tools = new Map<string, AnyTool<Ctx>>();

  register(tool: AnyTool<Ctx>): this {
    if (this.tools.has(tool.name)) throw new Error(`tool ${tool.name} is already registered`);
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(tool.name)) throw new Error(`invalid tool name ${tool.name}`);
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: AnyTool<Ctx>[]): this {
    for (const t of tools) this.register(t);
    return this;
  }

  get(name: string) {
    return this.tools.get(name);
  }

  list() {
    return [...this.tools.values()];
  }

  /** Tools the model may see for this environment, after project enable/disable settings. */
  available(environment: EnvironmentKind, settings: { enabled?: string[]; disabled?: string[] } = {}) {
    return this.list().filter((t) => {
      if (settings.disabled?.includes(t.name)) return false;
      if (!t.enabledByDefault && !settings.enabled?.includes(t.name)) return false;
      return t.environments === "all" || t.environments.includes(environment);
    });
  }

  definitionsForModel(tools: AnyTool<Ctx>[]): ToolDefinitionForModel[] {
    return tools.map((t) => {
      const schema = z.toJSONSchema(t.input, { target: "draft-7", io: "input" }) as Record<string, unknown>;
      delete schema.$schema;
      return { name: t.name, description: t.description, inputSchema: schema };
    });
  }

  /** Rejects unknown tools, tools not offered in this run, and arguments that do not match the schema. */
  validate(call: ToolCall, offered: Set<string>): ValidatedCall<Ctx> {
    const tool = this.tools.get(call.name);
    if (!tool) return { ok: false, call, error: `unknown tool "${call.name}"` };
    if (!offered.has(call.name))
      return { ok: false, call, error: `tool "${call.name}" is not available in this run` };
    const parsed = tool.input.safeParse(call.arguments ?? {});
    if (!parsed.success)
      return {
        ok: false,
        call,
        error: `invalid arguments for ${call.name}: ${z.prettifyError(parsed.error)}`,
      };
    return { ok: true, tool, input: parsed.data, call };
  }

  /** Output validation keeps handlers honest about what they return to the model. */
  async execute(tool: AnyTool<Ctx>, input: unknown, ctx: Ctx) {
    const result = await tool.handler(input, ctx);
    const parsed = tool.output.safeParse(result);
    if (!parsed.success)
      throw new Error(`tool ${tool.name} produced invalid output: ${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }
}
