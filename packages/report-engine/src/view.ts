import type { ReportCase, ReportModel } from "./model";

/**
 * The report a person reads (HTML, PDF, Word, Markdown): which test, what was expected, what happened, and its status.
 * It leaves out how the run worked (AI model, tokens, steps, ids, evidence hashes, screenshots, local file paths), so it
 * can be handed on as it is. The JSON report keeps the full record.
 */
export interface ReadableReport {
  title: string;
  /** "Site: shop.example.com · Tested 4 December 2026". */
  subtitle: string;
  /** One line on whether every test has a result. */
  completeness: string;
  complete: boolean;
  counts: { label: string; status: string; count: number }[];
  total: number;
  groups: { title: string; tests: ReadableTest[] }[];
  /**
   * When the brief listed ids (A1, A2, …): one row per test in brief order, for the table at the top. Empty otherwise.
   */
  index: { id: string; check: string; label: string; status: string; notes: string }[];
  /** Real product failures only. */
  problems: ReadableTest[];
  /** Tests the tool could not confirm (INCONCLUSIVE): not product failures. */
  toolIssues: ReadableTest[];
  /** Tests that could not run because of the environment, access or a blocked dependency. */
  blocked: ReadableTest[];
  /** Where the brief asked the report to be saved: written there, or why not. */
  savedCopy: string | null;
}

export interface ReadableTest {
  /** The brief's id for this test (A1, B12), when the brief listed ids. */
  briefId: string | null;
  title: string;
  status: string;
  /** PASS, FAIL, … as shown: "Pass", "Fail", "Blocked", "Not tested", "Skipped". */
  label: string;
  expected: string;
  happened: string;
  /** Extra context, such as a related test that failed. */
  note: string | null;
}

export const STATUS_LABEL: Record<string, string> = {
  PASS: "Pass",
  FAIL: "Fail",
  BLOCKED: "Blocked",
  INCONCLUSIVE: "Inconclusive",
  NOT_TESTED: "Not tested",
  SKIPPED: "Skipped",
  UNRESOLVED: "No result",
};

const ORDER = ["FAIL", "BLOCKED", "INCONCLUSIVE", "PASS", "NOT_TESTED", "SKIPPED", "UNRESOLVED"];

const ID_PREFIXES =
  "appr|as|att|bp|case|disc|ds|env|ev|eval|file|fx|kd|ks|mem|print|prj|prov|rep|req|run|step|stg|suite|ui|wn|wt";
const INTERNAL_ID = new RegExp(`\\b(?:${ID_PREFIXES})_[0-9a-f]{20}\\b`, "g");
const LOCAL_PATH =
  /(?:~|\/(?:Users|home|private|var|tmp|Volumes|opt))\/[^\s"'`<>|,;)\]]*|\b[A-Z]:\\[^\s"'`<>|,;)\]]*/g;

/**
 * Removes run internals from text the agent wrote: ids of cases and evidence, content hashes, element ids and local
 * file paths (a file keeps only its name). What is left is the observation itself.
 */
export function readable(text: string | null | undefined): string {
  return String(text ?? "")
    .replace(LOCAL_PATH, (p) => {
      const name = p.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
      return /\.[A-Za-z0-9]{1,6}$/.test(name) ? name : "";
    })
    .replace(INTERNAL_ID, "")
    .replace(/`?\b[0-9a-f]{12,64}\b`?/g, "")
    .replace(/\s*\((?:element\s+)?e\d{1,5}\)/g, "")
    .replace(/\belement e\d{1,5}\b/g, "element")
    .replace(/\(\s*[,;]?\s*\)|\[\s*\]|``/g, "")
    .replace(/[ \t]+([,.;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/** Ends a sentence once: "blocked." stays, "blocked" gets a full stop, "browser.." loses one. */
const sentence = (s: string) => {
  const t = s.trim().replace(/\.{2}$/, ".");
  return /[.!?…:)"'”’]$/.test(t) ? t : `${t}.`;
};

/** The run's own wording for tests it never reached, in words a reader of the report understands. */
function whyNotRun(c: ReportCase): string {
  const r = c.statusReason ?? "";
  if (/^dependency "/.test(r)) {
    const m = /^dependency "(.+)" \(.*\) was (\w+)/.exec(r);
    return m
      ? `Not tested: it follows “${m[1]}”, which was ${(STATUS_LABEL[m[2]!] ?? m[2]!).toLowerCase()}.`
      : "Not tested: a test it follows did not pass.";
  }
  if (/^run was cancelled/.test(r)) return "Not tested: testing was stopped before this test.";
  if (/^run failed/.test(r)) return "Not tested: testing stopped on an error before this test.";
  if (/^not run/.test(r)) return "Not tested: testing ended before this test was reached.";
  return readable(r) || "Not tested.";
}

function happened(c: ReportCase): string {
  return sentence(rawHappened(c));
}

function rawHappened(c: ReportCase): string {
  switch (c.status) {
    case "PASS":
      if (readable(c.actual)) return readable(c.actual);
      {
        const checks = c.assertions
          .filter((a) => a.passed)
          .map((a) => readable(a.description).replace(/[.;]+$/, ""))
          .filter(Boolean);
        return checks.length
          ? `Worked as expected. Checked: ${[...new Set(checks)].join("; ")}`
          : "Worked as expected.";
      }
    case "FAIL":
      return readable(c.actual) || "Did not work as expected.";
    case "BLOCKED":
      return readable(c.actual) || `Could not be completed: ${readable(c.blocker) || "blocked"}`;
    case "INCONCLUSIVE":
      return (
        readable(c.actual) ||
        `Not confirmed: ${readable(c.statusReason?.replace(/^tool issue:\s*/, "")) || "the check could not be made"}`
      );
    case "NOT_TESTED":
      return whyNotRun(c);
    case "SKIPPED":
      return `Skipped: ${readable(c.statusReason) || "out of scope"}`;
    default:
      return "No result was recorded.";
  }
}

function note(c: ReportCase, shown: string): string | null {
  const parts: string[] = [];
  if (c.status === "BLOCKED" && c.actual && c.blocker) parts.push(`Blocked by: ${readable(c.blocker)}`);
  // "blocked by <title> (case_…), which was BLOCKED": the brief's id of that case stays in the title.
  const blockedBy = /blocked by (.+?) \((?:case_[0-9a-f]+)\), which was (\w+)/.exec(c.statusReason ?? "");
  if (blockedBy)
    parts.push(
      `Depends on ${readable(blockedBy[1])}, which was ${(STATUS_LABEL[blockedBy[2]!] ?? blockedBy[2]!).toLowerCase()}`,
    );
  const reason = readable(
    c.statusReason
      ?.replace(/verified on its own; dependency .*$/, "")
      .replace(/;?\s*blocked by .+? \((?:case_[0-9a-f]+)\), which was \w+/, ""),
  );
  if (
    reason &&
    (c.status === "PASS" || c.status === "FAIL" || c.status === "BLOCKED") &&
    !shown.includes(reason)
  )
    parts.push(reason);
  return parts.length ? parts.join(" · ") : null;
}

const host = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

/** The report's title: the one recorded at the end of testing, else what was tested and where. Never the request. */
export function reportTitle(model: ReportModel): string {
  const own = readable(model.run.title);
  if (own) return own;
  const site = host(model.target.baseUrl);
  const suites = model.suites.map((s) => readable(s.title)).filter(Boolean);
  const what = suites.length
    ? `${suites.slice(0, 3).join(", ")}${suites.length > 3 ? ` and ${suites.length - 3} more` : ""}`
    : "Test report";
  return site && site !== "about:blank" ? `${what}: ${site}` : what;
}

export function readableReport(model: ReportModel): ReadableReport {
  const t = model.totals;
  const tested = new Date(model.run.endedAt ?? model.run.startedAt);
  const date = Number.isNaN(tested.getTime())
    ? ""
    : tested.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const site = host(model.target.baseUrl);
  const project = model.target.project && model.target.project !== "No project" ? model.target.project : "";
  const subtitle = [
    project,
    site && site !== "about:blank" ? `Site: ${site}` : "",
    date ? `Tested ${date}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const open = t.NOT_TESTED + t.unresolved;
  const complete = open === 0 && t.total > 0;
  const completeness = !t.total
    ? "No tests were recorded."
    : complete
      ? `All ${t.total} tests have a result.`
      : `${t.total - open} of ${t.total} tests have a result; ${open} ${open === 1 ? "was" : "were"} not tested.`;

  // With brief ids, tests follow the brief (A1, A2, …, B1); ones without an id keep their order after them.
  const ids = model.briefIds ?? [];
  const idOf = (c: ReportCase) => briefIdOf(c.title, ids);
  const rank = (c: ReportCase) => {
    const id = idOf(c);
    return id ? ids.indexOf(id) : ids.length;
  };
  const ordered = ids.length
    ? model.cases
        .map((c, i) => ({ c, i }))
        .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
        .map((x) => x.c)
    : model.cases;
  const toTest = (c: ReportCase): ReadableTest => {
    const shown = happened(c);
    return {
      briefId: idOf(c),
      title: readable(c.title),
      status: c.status,
      label: STATUS_LABEL[c.status] ?? c.status,
      expected: readable(c.expected),
      happened: shown,
      note: note(c, shown),
    };
  };
  const bySuite = new Map<string, ReportCase[]>();
  for (const c of ordered) bySuite.set(c.suite, [...(bySuite.get(c.suite) ?? []), c]);
  const groups = [...bySuite.entries()].map(([title, cases]) => ({
    title: readable(title),
    tests: cases.map(toTest),
  }));
  const all = ordered.map(toTest);
  const index = ids.length
    ? all.map((t) => ({
        id: t.briefId ?? "",
        check: t.briefId ? t.title.replace(new RegExp(`^${escapeRe(t.briefId)}[.:)]?\\s*`), "") : t.title,
        label: t.label,
        status: t.status,
        notes: t.status === "PASS" ? (t.note ?? "") : t.note ? `${t.happened} ${t.note}` : t.happened,
      }))
    : [];
  const copy = model.savedCopy;

  return {
    title: reportTitle(model),
    subtitle,
    completeness,
    complete,
    counts: ORDER.filter((s) => s !== "UNRESOLVED" || t.unresolved).map((s) => ({
      status: s,
      label: STATUS_LABEL[s]!,
      count: s === "UNRESOLVED" ? t.unresolved : t[s as keyof typeof t],
    })),
    total: t.total,
    groups,
    index,
    problems: all.filter((x) => x.status === "FAIL"),
    toolIssues: all.filter((x) => x.status === "INCONCLUSIVE"),
    blocked: all.filter((x) => x.status === "BLOCKED"),
    savedCopy: copy
      ? copy.written
        ? `A copy of this report was saved to ${copy.path}, as the brief asked.`
        : `The brief asked for this report to be saved to ${copy.path}; it was not saved there (${readable(copy.error) || "not allowed"}).`
      : null,
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The brief id a case title starts with or names ("A3 Login", "Login (A3)"), if it is one of the brief's ids. */
export function briefIdOf(title: string, ids: string[]): string | null {
  for (const id of ids)
    if (new RegExp(`(^|[^A-Za-z0-9])${escapeRe(id)}(?![A-Za-z0-9])`, "i").test(title)) return id;
  return null;
}
