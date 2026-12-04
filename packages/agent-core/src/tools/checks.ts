import { type AnyTool, defineTool } from "@sqa/tool-registry";
import { z } from "zod";
import type { ToolContext } from "../context";

function base(name: string, description: string) {
  return {
    name,
    description,
    category: "evidence" as const,
    environments: "all" as const,
    enabledByDefault: true,
    audit: { category: "evidence", recordsArguments: true },
    risk: "read" as const,
    approval: "never" as const,
    mutating: false,
  };
}

const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  tablet: { width: 820, height: 1180, mobile: true },
  mobile: { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 },
} as const;

/** Read-only quality checks. Each records evidence; the model decides how a finding affects a case. */
export const checkTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "check_accessibility",
      "Run an automated WCAG 2.1 A/AA accessibility audit (axe-core) on the current page and record the violations as evidence. Automated checks find only part of all accessibility problems.",
    ),
    input: z.object({}).strict(),
    output: z.object({
      evidenceId: z.string(),
      url: z.string(),
      violationCount: z.number(),
      violations: z.array(
        z.object({ id: z.string(), impact: z.string().nullable(), help: z.string(), nodes: z.number() }),
      ),
    }),
    handler: async (_input: Record<string, never>, ctx) => {
      const audit = await ctx.browser.active.accessibilityAudit();
      const violations = audit.violations.map((v) => ({
        ...v,
        nodes: v.nodes.map((n) => ctx.redactor.value(n)),
      }));
      const ev = await ctx.evidence.json(
        "accessibility",
        `Accessibility audit: ${violations.length} rule violation(s)`,
        { url: audit.url, standard: "WCAG 2.1 A/AA (axe-core)", passes: audit.passes, violations },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "browser",
      );
      return {
        evidenceId: ev.id,
        url: audit.url,
        violationCount: violations.length,
        violations: violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          nodes: v.nodes.length,
        })),
      };
    },
  }),
  defineTool({
    ...base(
      "check_visual",
      "Compare a masked screenshot of the current page with the project's stored baseline for the same name and viewport. The first comparison stores the baseline. Records the diff image when it changed.",
    ),
    input: z
      .object({
        name: z.string().min(1).max(120).describe("Stable name for this view, e.g. 'orders list'"),
        viewport: z.enum(["current", "desktop", "tablet", "mobile"]).default("current"),
        tolerance: z.number().min(0).max(0.5).default(0.001).describe("Allowed fraction of changed pixels"),
      })
      .strict(),
    output: z.object({
      outcome: z.enum(["baseline_created", "match", "changed", "size_changed"]),
      diffRatio: z.number(),
      evidenceIds: z.array(z.string()),
    }),
    handler: async (
      {
        name,
        viewport,
        tolerance,
      }: { name: string; viewport: keyof typeof VIEWPORTS | "current"; tolerance: number },
      ctx,
    ) => {
      if (!ctx.baselines) throw new Error("visual baselines are not configured for this run");
      const tab = ctx.browser.active;
      if (viewport !== "current") await tab.setViewport(VIEWPORTS[viewport]);
      try {
        const shot = await tab.screenshot();
        const path = (() => {
          try {
            return new URL(tab.url).pathname;
          } catch {
            return tab.url;
          }
        })();
        const key = `${name}|${path}|${viewport}`;
        const result = ctx.baselines.compare(key, shot.png, { tolerance });
        const at = { caseId: ctx.step.caseId, stepId: ctx.step.id };
        const ids: string[] = [];
        const shotEv = await ctx.evidence.screenshot(
          shot.png,
          `Visual: ${name} (${viewport})`,
          at,
          shot.maskedFields,
        );
        ids.push(shotEv.id);
        if (result.diffPng)
          ids.push(
            (
              await ctx.evidence.image(
                "visual_diff",
                result.diffPng,
                `Visual diff: ${name} (${viewport})`,
                at,
                "derived_from_masked_screenshots",
              )
            ).id,
          );
        const summary = await ctx.evidence.json(
          "visual_diff",
          `Visual comparison: ${name} — ${result.outcome}`,
          {
            name,
            path,
            viewport,
            // Lets the user accept this screenshot as the new baseline later, from the stored evidence alone.
            baselineKey: key,
            screenshotEvidenceId: shotEv.id,
            diffEvidenceId: ids[1] ?? null,
            outcome: result.outcome,
            diffPixels: result.diffPixels,
            diffRatio: result.diffRatio,
            tolerance,
          },
          at,
        );
        ids.push(summary.id);
        return { outcome: result.outcome, diffRatio: result.diffRatio, evidenceIds: ids };
      } finally {
        if (viewport !== "current") await tab.setViewport(null);
      }
    },
  }),
  defineTool({
    ...base(
      "check_performance",
      "Record navigation timings of the current page (TTFB, DOMContentLoaded, load, first contentful paint, transfer size) and compare them with optional budgets in milliseconds.",
    ),
    input: z
      .object({
        budgets: z
          .object({
            ttfbMs: z.number().positive().optional(),
            domContentLoadedMs: z.number().positive().optional(),
            loadMs: z.number().positive().optional(),
            firstContentfulPaintMs: z.number().positive().optional(),
          })
          .strict()
          .default({}),
      })
      .strict(),
    output: z.object({
      evidenceId: z.string(),
      timings: z.record(z.string(), z.number().nullable()),
      overBudget: z.array(z.object({ metric: z.string(), value: z.number(), budget: z.number() })),
    }),
    handler: async ({ budgets }: { budgets: Record<string, number | undefined> }, ctx) => {
      const timings = await ctx.browser.active.performanceTiming();
      if (!timings) throw new Error("no navigation timing is available for this page");
      const overBudget = Object.entries(budgets)
        .filter((e): e is [string, number] => typeof e[1] === "number")
        .flatMap(([metric, budget]) => {
          const value = timings[metric];
          return typeof value === "number" && value > budget ? [{ metric, value, budget }] : [];
        });
      const ev = await ctx.evidence.json(
        "performance",
        `Performance timings${overBudget.length ? ` (${overBudget.length} over budget)` : ""}`,
        { url: ctx.browser.active.url, timings, budgets, overBudget },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "browser",
      );
      return { evidenceId: ev.id, timings, overBudget };
    },
  }),
];
