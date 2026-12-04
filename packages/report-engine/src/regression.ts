import type { AssertionRow, EvidenceRow, TestCaseRow, TestStepRow } from "@sqa/storage";

/**
 * Turns passed cases into a Playwright Test file. Steps are replayed with accessible locators (role + name recorded
 * at run time), never the run's element ids. Secrets become `process.env` lookups; their values are never written.
 * A case is skipped, with the reason in a comment, when any of its steps or checks can't be replayed faithfully, so
 * the export never claims coverage it can't reproduce.
 */
export interface RegressionInput {
  runId: string;
  baseUrl: string;
  cases: TestCaseRow[];
  steps: TestStepRow[];
  assertions: AssertionRow[];
  evidence: EvidenceRow[];
}

export interface RegressionExport {
  source: string;
  exported: { caseId: string; title: string }[];
  skipped: { caseId: string; title: string; reason: string }[];
  /** Environment variables the file reads, one per secret reference. */
  env: string[];
}

/** Tools that only record, inspect or plan: they have no browser effect to replay. */
const NO_REPLAY =
  /^(test_|evidence_|knowledge_|memory_|console_|network_|check_|control_complete|file_list_fixtures|file_metadata|browser_inspect|browser_screenshot|browser_wait)/;

const str = (v: unknown) => JSON.stringify(String(v));
const envName = (ref: string) => `SQA_SECRET_${ref.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}`;

type Args = Record<string, unknown>;

function locator(a: Args): string | null {
  const role = a.targetRole;
  const name = a.targetName;
  if (typeof role !== "string" || !role || typeof name !== "string" || !name) return null;
  return `page.getByRole(${str(role)}, { name: ${str(name)}, exact: true })`;
}

function pathOf(url: string, baseUrl: string): string {
  try {
    const u = new URL(url);
    const b = new URL(baseUrl);
    return u.origin === b.origin ? `${u.pathname}${u.search}` : url;
  } catch {
    return url;
  }
}

function stepLine(step: TestStepRow, baseUrl: string, env: Set<string>): string | { skip: string } {
  const a = (step.arguments ?? {}) as Args;
  switch (step.tool) {
    case "browser_open":
      return `await page.goto(${str(pathOf(String(a.url), baseUrl))});`;
    case "browser_click":
    case "browser_double_click":
    case "browser_hover": {
      const l = locator(a);
      if (!l) return { skip: `step #${step.seq} (${step.tool}) has no recorded role and name` };
      const verb =
        step.tool === "browser_click" ? "click" : step.tool === "browser_hover" ? "hover" : "dblclick";
      return `await ${l}.${verb}();`;
    }
    case "browser_fill": {
      const l = locator(a);
      if (!l) return { skip: `step #${step.seq} (browser_fill) has no recorded role and name` };
      if (typeof a.secretRef === "string") {
        const name = envName(a.secretRef);
        env.add(name);
        return `await ${l}.fill(secret(${str(name)}));`;
      }
      if (typeof a.value !== "string" || /\[REDACTED\]/.test(a.value))
        return { skip: `step #${step.seq} filled a value that was redacted` };
      return `await ${l}.fill(${str(a.value)});`;
    }
    case "browser_select": {
      const l = locator(a);
      if (!l || a.value === undefined)
        return { skip: `step #${step.seq} (browser_select) can't be replayed` };
      return `await ${l}.selectOption(${JSON.stringify(a.value)});`;
    }
    case "browser_press": {
      if (typeof a.key !== "string") return { skip: `step #${step.seq} (browser_press) has no key` };
      const l = locator(a);
      return l ? `await ${l}.press(${str(a.key)});` : `await page.keyboard.press(${str(a.key)});`;
    }
    case "control_request_user_input":
      return {
        skip: `step #${step.seq} needed a person (${String(a.kind ?? "input")}), e.g. a one-time code`,
      };
    default:
      if (NO_REPLAY.test(step.tool)) return "";
      return { skip: `step #${step.seq} uses ${step.tool}, which the export can't replay` };
  }
}

function assertionLine(a: AssertionRow, evidence: EvidenceRow[]): string | { skip: string } {
  const ev = evidence.find((e) => a.evidenceIds.includes(e.id));
  const inline = (ev?.inline ?? {}) as {
    check?: Record<string, unknown>;
    element?: { role: string; name: string };
  };
  const c = inline.check;
  if (!c || a.method !== "deterministic") return { skip: `check "${a.description}" was not deterministic` };
  const el = inline.element;
  const byRole =
    el?.role && el.name ? `page.getByRole(${str(el.role)}, { name: ${str(el.name)}, exact: true })` : null;
  switch (c.type) {
    case "text_present":
      return `await expect(page.getByText(${str(c.text)}).first()).toBeVisible();`;
    case "text_absent":
      return `await expect(page.getByText(${str(c.text)})).toHaveCount(0);`;
    case "url_contains":
      return `expect(page.url()).toContain(${str(c.value)});`;
    case "url_not_contains":
      return `expect(page.url()).not.toContain(${str(c.value)});`;
    case "title_contains":
      return `expect(await page.title()).toContain(${str(c.value)});`;
    case "element_role_present":
      return `await expect(page.getByRole(${str(c.role)}, { name: ${str(c.name)}, exact: true })).toBeVisible();`;
    case "element_present":
      return byRole
        ? `await expect(${byRole}).toBeVisible();`
        : { skip: `check "${a.description}" has no role/name` };
    case "element_absent":
      return byRole
        ? `await expect(${byRole}).toHaveCount(0);`
        : { skip: `check "${a.description}" has no role/name` };
    case "element_enabled":
      return byRole
        ? `await expect(${byRole}).toBeEnabled();`
        : { skip: `check "${a.description}" has no role/name` };
    case "element_text_equals":
      return byRole
        ? `await expect(${byRole}).toHaveText(${str(c.text)});`
        : { skip: `check "${a.description}" has no role/name` };
    case "element_text_contains":
      return byRole
        ? `await expect(${byRole}).toContainText(${str(c.text)});`
        : { skip: `check "${a.description}" has no role/name` };
    default:
      return { skip: `check type ${String(c.type)} is not exported` };
  }
}

export function exportRegression(input: RegressionInput): RegressionExport {
  const env = new Set<string>();
  const exported: RegressionExport["exported"] = [];
  const skipped: RegressionExport["skipped"] = [];
  const blocks: string[] = [];

  // A case relies on the state its dependencies left behind (e.g. being signed in). It is exportable only if every
  // dependency is: the dependency's steps are replayed first, in the same test.
  const byId = new Map(input.cases.map((c) => [c.id, c]));
  const replayable = new Map<string, { lines: string[]; env: Set<string> } | { skip: string }>();

  const build = (
    c: TestCaseRow,
    seen: Set<string>,
  ): { lines: string[]; env: Set<string> } | { skip: string } => {
    const cached = replayable.get(c.id);
    if (cached) return cached;
    if (seen.has(c.id)) return { skip: "dependency cycle" };
    seen.add(c.id);
    const prefix: string[] = [];
    const env = new Set<string>();
    for (const depId of c.dependsOn) {
      const dep = byId.get(depId);
      const r = dep?.status === "PASS" ? build(dep, seen) : undefined;
      if (!dep || !r || "skip" in r) {
        const skip = {
          skip:
            dep && r && "skip" in r
              ? `depends on "${dep.title}", which can't be exported (${r.skip})`
              : `depends on "${dep?.title ?? depId}", which did not pass`,
        };
        replayable.set(c.id, skip);
        return skip;
      }
      prefix.push(...r.lines);
      for (const e of r.env) env.add(e);
    }
    const own = caseLines(c, env);
    const result = "skip" in own ? own : { lines: [...prefix, ...own.lines], env };
    replayable.set(c.id, result);
    return result;
  };

  const caseLines = (c: TestCaseRow, caseEnv: Set<string>): { lines: string[] } | { skip: string } => {
    // Checks run between steps, so interleave them by the step they were recorded at.
    const steps = input.steps.filter((s) => s.caseId === c.id && s.ok).sort((a, b) => a.seq - b.seq);
    const seqOf = new Map(input.steps.map((s) => [s.id, s.seq]));
    const checks = input.assertions
      .filter((a) => a.caseId === c.id && a.passed)
      .map((a) => ({ a, seq: (a.stepId ? seqOf.get(a.stepId) : undefined) ?? Number.MAX_SAFE_INTEGER }));
    const lines: string[] = [];
    const items = [
      ...steps.map((s) => ({ seq: s.seq, order: 0, line: () => stepLine(s, input.baseUrl, caseEnv) })),
      ...checks.map(({ a, seq }) => ({ seq, order: 1, line: () => assertionLine(a, input.evidence) })),
    ].sort((x, y) => x.seq - y.seq || x.order - y.order);
    for (const item of items) {
      const r = item.line();
      if (typeof r === "object") return r;
      if (r) lines.push(r);
    }
    if (!checks.length) return { skip: "no deterministic checks to assert" };
    return { lines };
  };

  for (const c of input.cases) {
    if (c.status !== "PASS") continue;
    const r = build(c, new Set());
    if ("skip" in r) {
      skipped.push({ caseId: c.id, title: c.title, reason: r.skip });
      blocks.push(`// Not exported: ${c.title.replaceAll("\n", " ")} — ${r.skip}`);
      continue;
    }
    const lines = r.lines.some((l) => l.includes("page.goto"))
      ? r.lines
      : [`await page.goto("/");`, ...r.lines];
    const caseEnv = r.env;
    for (const e of caseEnv) env.add(e);
    exported.push({ caseId: c.id, title: c.title });
    blocks.push(`test(${str(c.title)}, async ({ page }) => {\n${lines.map((l) => `  ${l}`).join("\n")}\n});`);
  }

  const header = [
    `// Generated by SQA Agent Desktop from passed cases of run ${input.runId}.`,
    "// Review before committing. Point it at a test environment, never production.",
    `// Run: SQA_BASE_URL=${input.baseUrl} npx playwright test`,
    'import { expect, test } from "@playwright/test";',
    "",
    `test.use({`,
    `  baseURL: process.env.SQA_BASE_URL ?? ${str(input.baseUrl)},`,
    "  // Optional: a specific Chromium build, otherwise Playwright's own.",
    "  launchOptions: process.env.SQA_CHROMIUM_PATH ? { executablePath: process.env.SQA_CHROMIUM_PATH } : {},",
    `});`,
  ];
  if (env.size)
    header.push(
      "",
      "/** Credentials come from the environment; the export never contains their values. */",
      "function secret(name: string): string {",
      "  const v = process.env[name];",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this is generated source, the placeholder is intended.
      "  if (!v) throw new Error(`set ${name} to run this test`);",
      "  return v;",
      "}",
    );
  return {
    source: `${[...header, "", ...blocks].join("\n")}\n`,
    exported,
    skipped,
    env: [...env],
  };
}
