import { ActionError, ALLOWED_KEYS } from "@sqa/browser-runtime";
import { BrowserObservation } from "@sqa/shared";
import { type AnyTool, defineTool } from "@sqa/tool-registry";
import { z } from "zod";
import type { ToolContext } from "../context";
import { pageState } from "./other";

const ElementId = z
  .string()
  .regex(/^e\d{1,6}$/, "use an element id from the latest observation, e.g. e12")
  .describe("Element id from the latest browser observation");
const TargetName = z
  .string()
  .max(200)
  .optional()
  .describe("Optional: the element's visible name, for audit readability");

const ObservationOut = z.object({ observation: BrowserObservation });
const ActionOut = z.object({
  ok: z.literal(true),
  url: z.string(),
  title: z.string(),
  targetName: z.string().optional(),
  observation: BrowserObservation.optional(),
});

const ACTION_ELEMENTS = 100;

/** Observes the active page, redacts it, captures nothing else. */
export async function observe(ctx: ToolContext, maxElements = 150) {
  const raw = await ctx.browser.observe({ maxElements });
  const observation = ctx.redactor.value({ ...raw, screenshotReference: undefined }) as z.infer<
    typeof BrowserObservation
  >;
  ctx.rememberObservation(observation.elements);
  return observation;
}

/** The page after an action. Smaller than an inspection: browser_inspect returns more when the model needs it. */
async function afterAction(ctx: ToolContext, targetName?: string) {
  const observation = await observe(ctx, ACTION_ELEMENTS);
  return { ok: true as const, url: observation.url, title: observation.title, targetName, observation };
}

function base(name: string, description: string) {
  return {
    name,
    description,
    category: "browser" as const,
    environments: "all" as const,
    enabledByDefault: true,
    audit: { category: "browser", recordsArguments: true },
  };
}

/** Wraps runtime errors as tool errors the model can act on. */
function wrap<A, R>(fn: (args: A, ctx: ToolContext) => Promise<R>) {
  return async (args: A, ctx: ToolContext) => {
    try {
      return await fn(args, ctx);
    } catch (error) {
      if (error instanceof ActionError) throw new Error(`${error.code}: ${error.message}`);
      throw error;
    }
  };
}

export const browserTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base("browser_open", "Navigate the active tab to a URL within the environment's allowed domains."),
    input: z.object({ url: z.string().url() }).strict(),
    output: ActionOut,
    risk: "read",
    approval: "policy",
    mutating: false,
    handler: wrap(async ({ url }: { url: string }, ctx) => {
      await ctx.browser.forAgent().navigate(url);
      return afterAction(ctx);
    }),
  }),
  defineTool({
    ...base(
      "browser_inspect",
      "Return a structured, redacted observation of the visible page: text, interactive elements with ids, forms, dialogs, tabs, console and network problems.",
    ),
    input: z
      .object({
        scope: z.enum(["visible_page", "full_page"]).default("visible_page"),
        maxElements: z.number().int().min(10).max(400).optional(),
      })
      .strict(),
    output: ObservationOut,
    risk: "read",
    approval: "never",
    mutating: false,
    handler: wrap(async (args: { scope: string; maxElements?: number }, ctx) => ({
      observation: await observe(ctx, args.maxElements ?? (args.scope === "full_page" ? 300 : 150)),
    })),
  }),
  defineTool({
    ...base(
      "browser_click",
      "Click an element. The application checks it is visible, enabled, stable and not covered first.",
    ),
    input: z.object({ elementId: ElementId, targetName: TargetName }).strict(),
    output: ActionOut,
    risk: "read",
    approval: "policy",
    mutating: true,
    handler: wrap(async ({ elementId }: { elementId: string }, ctx) => {
      const name = ctx.lastObservedName(elementId);
      await ctx.browser.forAgent().click(elementId);
      return afterAction(ctx, name);
    }),
  }),
  defineTool({
    ...base("browser_double_click", "Double-click an element."),
    input: z.object({ elementId: ElementId, targetName: TargetName }).strict(),
    output: ActionOut,
    risk: "read",
    approval: "policy",
    mutating: true,
    handler: wrap(async ({ elementId }: { elementId: string }, ctx) => {
      const name = ctx.lastObservedName(elementId);
      await ctx.browser.forAgent().click(elementId, { clickCount: 2 });
      return afterAction(ctx, name);
    }),
  }),
  defineTool({
    ...base(
      "browser_fill",
      "Replace the value of a text field. Give either `value` (plain test data) or `secretRef` (a stored secret such as a password; you never see its value).",
    ),
    input: z
      .object({
        elementId: ElementId,
        value: z.string().max(5000).optional(),
        secretRef: z.string().max(100).optional(),
        targetName: TargetName,
      })
      .strict()
      .refine(
        (v) => (v.value === undefined) !== (v.secretRef === undefined),
        "give exactly one of value or secretRef",
      ),
    output: z.object({
      ok: z.literal(true),
      elementId: z.string(),
      valueLength: z.number(),
      usedSecret: z.boolean(),
    }),
    risk: "input",
    approval: "policy",
    mutating: false,
    handler: wrap(async (args: { elementId: string; value?: string; secretRef?: string }, ctx) => {
      let text = args.value ?? "";
      if (args.secretRef) {
        const secret = await ctx.secret(args.secretRef);
        if (secret === undefined)
          throw new Error(
            `no stored secret named "${args.secretRef}"; available: ${ctx.secretRefs.join(", ") || "none"}`,
          );
        ctx.redactor.addSecret(secret);
        text = secret;
      }
      const r = await ctx.browser.forAgent().fill(args.elementId, text);
      return {
        ok: true as const,
        elementId: args.elementId,
        valueLength: r.valueLength,
        usedSecret: args.secretRef !== undefined,
      };
    }),
  }),
  defineTool({
    ...base("browser_select", "Choose option(s) in a select element by visible text or value."),
    input: z
      .object({
        elementId: ElementId,
        values: z.array(z.string().max(200)).min(1).max(20),
        targetName: TargetName,
      })
      .strict(),
    output: ActionOut,
    risk: "input",
    approval: "policy",
    mutating: false,
    handler: wrap(async ({ elementId, values }: { elementId: string; values: string[] }, ctx) => {
      await ctx.browser.forAgent().select(elementId, values);
      return afterAction(ctx, ctx.lastObservedName(elementId));
    }),
  }),
  ...(["check", "uncheck"] as const).map((verb) =>
    defineTool({
      ...base(`browser_${verb}`, `${verb === "check" ? "Check" : "Uncheck"} a checkbox, radio or switch.`),
      input: z.object({ elementId: ElementId, targetName: TargetName }).strict(),
      output: ActionOut,
      risk: "input",
      approval: "policy",
      mutating: false,
      handler: wrap(async ({ elementId }: { elementId: string }, ctx: ToolContext) => {
        await ctx.browser.forAgent().setChecked(elementId, verb === "check");
        return afterAction(ctx, ctx.lastObservedName(elementId));
      }),
    }),
  ),
  defineTool({
    ...base(
      "browser_press",
      `Press a key, optionally on a focused element. Keys: ${ALLOWED_KEYS.join(", ")}; modifiers as "Shift+Tab".`,
    ),
    input: z.object({ key: z.string().min(1).max(30), elementId: ElementId.optional() }).strict(),
    output: ActionOut,
    risk: "input",
    approval: "policy",
    mutating: true,
    handler: wrap(async ({ key, elementId }: { key: string; elementId?: string }, ctx) => {
      await ctx.browser.forAgent().press(key, elementId);
      return afterAction(ctx);
    }),
  }),
  defineTool({
    ...base("browser_scroll", "Scroll the page."),
    input: z
      .object({
        direction: z.enum(["up", "down", "top", "bottom"]),
        amount: z.number().int().min(50).max(5000).optional(),
      })
      .strict(),
    output: ActionOut,
    risk: "read",
    approval: "never",
    mutating: false,
    handler: wrap(
      async (
        { direction, amount }: { direction: "up" | "down" | "top" | "bottom"; amount?: number },
        ctx,
      ) => {
        await ctx.browser.forAgent().scroll(direction, amount);
        return afterAction(ctx);
      },
    ),
  }),
  defineTool({
    ...base("browser_hover", "Move the pointer over an element (menus, tooltips)."),
    input: z.object({ elementId: ElementId }).strict(),
    output: ActionOut,
    risk: "read",
    approval: "never",
    mutating: false,
    handler: wrap(async ({ elementId }: { elementId: string }, ctx) => {
      await ctx.browser.forAgent().hover(elementId);
      return afterAction(ctx, ctx.lastObservedName(elementId));
    }),
  }),
  defineTool({
    ...base(
      "browser_wait",
      "Wait for text to appear, for the URL to contain a value, or for a fixed time (max 10s).",
    ),
    input: z
      .object({
        text: z.string().max(200).optional(),
        urlContains: z.string().max(200).optional(),
        ms: z.number().int().min(100).max(10_000).optional(),
      })
      .strict(),
    output: z.object({ satisfied: z.boolean(), url: z.string() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: wrap(async (args: { text?: string; urlContains?: string; ms?: number }, ctx) => {
      const tab = ctx.browser.forAgent();
      let satisfied = true;
      if (args.text) satisfied = await tab.waitForText(args.text, args.ms ?? 8000);
      else if (args.urlContains) satisfied = await tab.waitForUrl(args.urlContains, args.ms ?? 8000);
      else await new Promise((r) => setTimeout(r, args.ms ?? 1000));
      return { satisfied, url: tab.url };
    }),
  }),
  ...(["back", "forward", "reload"] as const).map((verb) =>
    defineTool({
      ...base(`browser_${verb}`, `${verb[0]!.toUpperCase()}${verb.slice(1)} in the active tab.`),
      input: z.object({}).strict(),
      output: ActionOut,
      risk: verb === "reload" ? ("input" as const) : ("read" as const),
      approval: "policy" as const,
      mutating: verb === "reload",
      handler: wrap(async (_: Record<string, never>, ctx: ToolContext) => {
        await ctx.browser.forAgent()[verb]();
        return afterAction(ctx);
      }),
    }),
  ),
  defineTool({
    ...base(
      "browser_new_tab",
      "Open a new tab (optionally at a URL within the allowed domains) and make it active, like a browser. Use it to compare pages side by side, keep a list open while checking details, or test behaviour across tabs.",
    ),
    input: z.object({ url: z.string().url().optional() }).strict(),
    output: ActionOut,
    risk: "read",
    approval: "policy",
    mutating: false,
    handler: wrap(async ({ url }: { url?: string }, ctx) => {
      ctx.browser.forAgent();
      await ctx.browser.newTab(url);
      return afterAction(ctx);
    }),
  }),
  defineTool({
    ...base("browser_switch_tab", "Make another tab active."),
    input: z.object({ tabId: z.string().regex(/^tab-\d+$/) }).strict(),
    output: ActionOut,
    risk: "read",
    approval: "never",
    mutating: false,
    handler: wrap(async ({ tabId }: { tabId: string }, ctx) => {
      ctx.browser.forAgent();
      await ctx.browser.switchTab(tabId);
      return afterAction(ctx);
    }),
  }),
  defineTool({
    ...base("browser_close_tab", "Close a tab other than the last one."),
    input: z.object({ tabId: z.string().regex(/^tab-\d+$/) }).strict(),
    output: z.object({
      ok: z.literal(true),
      tabs: z.array(z.object({ id: z.string(), url: z.string(), title: z.string(), active: z.boolean() })),
    }),
    risk: "read",
    approval: "never",
    mutating: false,
    handler: wrap(async ({ tabId }: { tabId: string }, ctx) => {
      ctx.browser.forAgent();
      await ctx.browser.closeTab(tabId);
      return { ok: true as const, tabs: ctx.browser.tabList() };
    }),
  }),
  defineTool({
    ...base(
      "browser_screenshot",
      "Capture a screenshot of the active tab as evidence for the current case. Sensitive fields are masked.",
    ),
    input: z
      .object({ title: z.string().max(200).default("Screenshot"), fullPage: z.boolean().default(false) })
      .strict(),
    output: z.object({ evidenceId: z.string(), reference: z.string() }),
    risk: "read",
    approval: "never",
    mutating: false,
    handler: wrap(async ({ title, fullPage }: { title: string; fullPage: boolean }, ctx) => {
      if (!ctx.screenshots) {
        const ev = await pageState(ctx, title);
        return { evidenceId: ev.id, reference: ev.uri };
      }
      const shot = await ctx.browser.active.screenshot({ fullPage });
      const ev = await ctx.evidence.screenshot(
        shot.png,
        title,
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        shot.maskedFields,
      );
      return { evidenceId: ev.id, reference: ev.uri };
    }),
  }),
];
