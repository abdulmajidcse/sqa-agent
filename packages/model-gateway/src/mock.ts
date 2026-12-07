import type {
  AgentContinuation,
  AgentRequest,
  AgentResponse,
  BrowserObservation,
  ConnectionTestResult,
  ModelCapabilities,
  ModelProvider,
  ObservedElement,
  ToolCall,
  ToolResult,
} from "@sqa/shared";
import { DEFAULT_CAPABILITIES } from "./config";
import { FOLLOW_UP_PREFIX, MID_RUN_PREFIX } from "./prompt";

/**
 * Deterministic mock agent. It uses the same normalized protocol as real providers and reasons only from what the
 * request contains: the goal, the run state and the observations returned by tool calls. It has no knowledge of any
 * particular application. Generic heuristics drive it:
 *
 * - "login"/"sign in" goals: find a form with a password field, test the required-field check, wrong password,
 *   valid sign-in, and any follow-up verification step (asks the user for one-time codes), then sign out.
 * - other goals: sign in if a login form is in the way, find navigation links whose text matches goal keywords,
 *   inspect list and detail pages, try a state-changing action on a detail page, a creation form with an
 *   empty-submit negative case and an upload, and any download link.
 *
 * - a follow-up message in the same chat: a short case for it in a new tab, citing files attached earlier in the chat.
 * - a general chat (no target site): runs a command the message quotes in backticks, searches the web when asked to
 *   search or look something up, then answers in plain text, which ends the turn.
 * - a message sent while working is acknowledged; a one-time code sent in chat is filled by its secretRef.
 *
 * It decides the next step by replaying the conversation into a small state object each turn, so it is a pure
 * function of the request (no hidden memory), which is what makes it suitable for tests and run recovery.
 */
export class MockProvider implements ModelProvider {
  readonly id: string;
  constructor(id = "mock") {
    this.id = id;
  }
  async getCapabilities(): Promise<ModelCapabilities> {
    return DEFAULT_CAPABILITIES.mock;
  }
  async testConnection(): Promise<ConnectionTestResult> {
    return { ok: true, latencyMs: 0, model: "mock-sqa-1" };
  }
  async createResponse(request: AgentRequest): Promise<AgentResponse> {
    return decide(request);
  }
  async continueResponse(request: AgentContinuation): Promise<AgentResponse> {
    return decide(request);
  }
}

interface Replay {
  /** Results by our own call id, so the script can look at what earlier steps returned. */
  results: Map<string, ToolResult>;
  lastObservation?: BrowserObservation;
  /** Every observation seen, by URL. */
  pages: Map<string, BrowserObservation>;
  turn: number;
  /** Ids of the plan entities as created (returned by test_create_*). */
  created: Map<string, string>;
}

function replay(request: AgentRequest): Replay {
  const r: Replay = { results: new Map(), pages: new Map(), turn: 0, created: new Map() };
  for (const m of request.messages) {
    if (m.role === "assistant") r.turn++;
    if (m.role !== "tool") continue;
    for (const res of m.results) {
      r.results.set(res.callId, res);
      const out = res.output as { observation?: BrowserObservation; id?: string } | undefined;
      // History keeps only the latest few full observations; trimmed ones carry just url and title.
      if (res.ok && isFull(out?.observation)) {
        r.lastObservation = out.observation;
        r.pages.set(out.observation.url, out.observation);
      }
      if (res.ok && out?.id && /^mk-(suite|case|disc)-/.test(res.callId))
        r.created.set(res.callId.replace(/#.*$/, ""), out.id);
    }
  }
  return r;
}

const isFull = (o: unknown): o is BrowserObservation =>
  Array.isArray((o as { elements?: unknown } | undefined)?.elements);
/** A form that submits data (not sign-in, and not a bare button form such as sign-out or a status action). */
const isDataForm = (f: BrowserObservation["forms"][number]) =>
  !f.hasPassword && f.method === "POST" && f.fieldIds.length > 0;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const find = (obs: BrowserObservation | undefined, pred: (e: ObservedElement) => boolean) =>
  obs?.elements.find(pred);
const byRole = (obs: BrowserObservation | undefined, role: string, re: RegExp) =>
  find(obs, (e) => e.role === role && re.test(e.name));

function call(id: string, name: string, args: unknown, reason: string): ToolCall {
  return { id, name, arguments: args, reason };
}

/** A step either produces calls, or is skipped when its precondition fails (returns null). */
type Step = (s: Replay, req: AgentRequest) => ToolCall[] | null | "done";

const GOAL_STOPWORDS = new Set([
  "test",
  "the",
  "and",
  "flow",
  "complete",
  "full",
  "give",
  "me",
  "a",
  "report",
  "discover",
  "of",
  "on",
  "this",
  "for",
  "with",
  "please",
  "check",
  "all",
  "my",
  "app",
  "application",
  "end",
  "to",
]);

function goalKeywords(goal: string) {
  return norm(goal)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !GOAL_STOPWORDS.has(w))
    .map((w) => w.replace(/s$/, ""));
}

function loginForm(obs?: BrowserObservation) {
  const form = obs?.forms.find((f) => f.hasPassword);
  if (!form || !obs) return undefined;
  const fields = obs.elements.filter((e) => form.fieldIds.includes(e.id));
  const user =
    fields.find((e) => e.inputType === "email" || /email|user|login/i.test(e.name)) ??
    fields.find((e) => e.inputType !== "password");
  const pass = fields.find((e) => e.inputType === "password");
  const submit = obs.elements.find((e) => form.submitIds.includes(e.id));
  return user && pass && submit ? { form, user, pass, submit } : undefined;
}

function codeForm(obs?: BrowserObservation) {
  if (!obs) return undefined;
  const field =
    obs.elements.find((e) => e.sensitive && e.inputType !== "password") ??
    obs.elements.find((e) => /code|otp|one-time|verification/i.test(e.name) && e.role === "textbox");
  if (!field) return undefined;
  const submit = obs.elements.find((e) => e.role === "button" && e.formId === field.formId);
  return submit ? { field, submit } : undefined;
}

function signOut(obs?: BrowserObservation) {
  return byRole(obs, "button", /sign ?out|log ?out/i) ?? byRole(obs, "link", /sign ?out|log ?out/i);
}

function out<T>(s: Replay, id: string): T | undefined {
  return s.results.get(id)?.output as T | undefined;
}
function obsAfter(s: Replay, id: string): BrowserObservation | undefined {
  const o = out<{ observation?: unknown }>(s, id)?.observation;
  return isFull(o) ? o : undefined;
}

function errorTextOn(obs?: BrowserObservation) {
  return obs?.visibleText.find((t) => /invalid|incorrect|required|error|not valid|must|wrong/i.test(t));
}

function dashboardHeading(obs?: BrowserObservation) {
  return obs?.headings[0] ?? obs?.title ?? "";
}

/**
 * Each scenario is an ordered list of steps; the first step whose calls have not all been answered yet runs.
 * Steps are keyed by call ids so that replay can tell which ones already ran.
 */
function loginScenario(): { key: string; step: Step }[] {
  const suite = (s: Replay) => s.created.get("mk-suite-login");
  const kase = (s: Replay, name: string) => s.created.get(`mk-case-${name}`);
  return [
    {
      key: "inspect",
      step: (_s, req) => [
        call(
          "mk-open",
          "browser_open",
          { url: req.context.targetUrl },
          "Open the target to see where it starts",
        ),
      ],
    },
    credentialsStep("mk"),
    {
      key: "discover",
      step: (s) => {
        // Planning steps run once; later pages (signed in) must not re-trigger them.
        if (s.results.has("mk-disc-form")) return null;
        const lf = loginForm(s.lastObservation);
        if (!lf)
          return [
            call(
              "mk-finish-nologin",
              "test_finish",
              { summary: "No sign-in form was found on the start page." },
              "Nothing to test",
            ),
          ];
        return [
          call(
            "mk-disc-form",
            "test_add_discovery",
            {
              kind: "form",
              title: `Sign-in form (${lf.form.name || "unnamed"})`,
              detail: `Fields: ${lf.user.name}, ${lf.pass.name}; submit "${lf.submit.name}"`,
              confidence: "high",
            },
            "Record the sign-in form",
          ),
          call(
            "mk-suite-login",
            "test_create_suite",
            { title: "Authentication", objective: "Sign-in behaviour discovered on the target" },
            "Group authentication cases",
          ),
        ];
      },
    },
    {
      key: "plan",
      step: (s) => {
        const sid = suite(s);
        if (!sid) return null;
        const disc = s.created.get("mk-disc-form");
        return [
          call(
            "mk-case-empty",
            "test_create_case",
            {
              suiteId: sid,
              title: "Sign-in with empty fields is rejected",
              objective: "Required-field validation",
              expected: "The form is not accepted and an error or the same form is shown",
              priority: "P2",
              severity: "minor",
              discoveryIds: disc ? [disc] : [],
            },
            "Negative case",
          ),
          call(
            "mk-case-wrong",
            "test_create_case",
            {
              suiteId: sid,
              title: "Sign-in with a wrong password is rejected",
              objective: "Credential validation",
              expected: "An error message is shown and the user stays signed out",
              priority: "P1",
              severity: "major",
              discoveryIds: disc ? [disc] : [],
            },
            "Negative case",
          ),
          call(
            "mk-case-valid",
            "test_create_case",
            {
              suiteId: sid,
              title: "Sign-in with valid credentials succeeds",
              objective: "Happy path",
              expected: "The user reaches the signed-in area",
              priority: "P0",
              severity: "critical",
              discoveryIds: disc ? [disc] : [],
            },
            "Positive case",
          ),
        ];
      },
    },
    // --- empty submit ---
    {
      key: "empty-start",
      step: (s) => [
        call(
          "mk-empty-start",
          "test_update_case",
          { caseId: kase(s, "empty")!, state: "running" },
          "Start case",
        ),
      ],
    },
    {
      key: "empty-run",
      step: (s) => {
        const lf = loginForm(s.lastObservation);
        if (!lf) return null;
        return [
          call(
            "mk-empty-click",
            "browser_click",
            { elementId: lf.submit.id },
            "Submit without entering anything",
          ),
        ];
      },
    },
    {
      key: "empty-verify",
      step: (s) => {
        const after = obsAfter(s, "mk-empty-click") ?? s.lastObservation;
        const still = loginForm(after);
        return [
          call("mk-empty-shot", "evidence_capture", { title: "After empty submit" }, "Evidence"),
          still
            ? call(
                "mk-empty-assert",
                "test_record_assertion",
                {
                  caseId: kase(s, "empty")!,
                  description: "Sign-in form is still shown",
                  check: { type: "element_present", elementId: still.submit.id },
                },
                "Verify we were not signed in",
              )
            : call(
                "mk-empty-assert",
                "test_record_assertion",
                {
                  caseId: kase(s, "empty")!,
                  description: "Sign-in form is still shown",
                  check: { type: "text_present", text: dashboardHeading(s.pages.values().next().value) },
                },
                "Verify",
              ),
        ];
      },
    },
    {
      key: "empty-result",
      step: (s) => {
        const passed = out<{ passed?: boolean }>(s, "mk-empty-assert")?.passed ?? false;
        return [
          passed
            ? call(
                "mk-empty-result",
                "test_record_result",
                { caseId: kase(s, "empty")!, status: "PASS" },
                "Assertion passed",
              )
            : call(
                "mk-empty-result",
                "test_record_result",
                {
                  caseId: kase(s, "empty")!,
                  status: "FAIL",
                  actual: "The empty form was accepted",
                  failureClassification: "PRODUCT_DEFECT",
                },
                "Assertion failed",
              ),
        ];
      },
    },
    // --- wrong password ---
    {
      key: "wrong-start",
      step: (s) => [
        call(
          "mk-wrong-start",
          "test_update_case",
          { caseId: kase(s, "wrong")!, state: "running" },
          "Start case",
        ),
      ],
    },
    {
      key: "wrong-run",
      step: (s) => {
        const lf = loginForm(s.lastObservation);
        if (!lf) return null;
        return [
          call(
            "mk-wrong-user",
            "browser_fill",
            { elementId: lf.user.id, secretRef: "username" },
            "Enter the stored test account",
          ),
          call(
            "mk-wrong-pass",
            "browser_fill",
            { elementId: lf.pass.id, value: "definitely-not-the-password-1" },
            "Enter a wrong password",
          ),
          call("mk-wrong-click", "browser_click", { elementId: lf.submit.id }, "Submit"),
        ];
      },
    },
    {
      key: "wrong-verify",
      step: (s) => {
        const after = obsAfter(s, "mk-wrong-click") ?? s.lastObservation;
        const err = errorTextOn(after);
        return [
          call("mk-wrong-shot", "evidence_capture", { title: "After wrong password" }, "Evidence"),
          call(
            "mk-wrong-assert",
            "test_record_assertion",
            {
              caseId: kase(s, "wrong")!,
              description: "An error message is shown",
              check: err ? { type: "text_present", text: err } : { type: "text_present", text: "invalid" },
            },
            "Verify the rejection",
          ),
          call(
            "mk-wrong-assert2",
            "test_record_assertion",
            {
              caseId: kase(s, "wrong")!,
              description: "Password field is still present (not signed in)",
              check: {
                type: "element_role_present",
                role: "textbox",
                name: loginForm(after)?.pass.name ?? "Password",
              },
            },
            "Verify still signed out",
          ),
        ];
      },
    },
    {
      key: "wrong-result",
      step: (s) => {
        const a = out<{ passed?: boolean; actual?: string }>(s, "mk-wrong-assert");
        const b = out<{ passed?: boolean }>(s, "mk-wrong-assert2");
        const passed = a?.passed && b?.passed;
        return [
          passed
            ? call(
                "mk-wrong-result",
                "test_record_result",
                { caseId: kase(s, "wrong")!, status: "PASS" },
                "Both assertions passed",
              )
            : call(
                "mk-wrong-result",
                "test_record_result",
                {
                  caseId: kase(s, "wrong")!,
                  status: "FAIL",
                  actual: a?.actual ?? "No error message was shown",
                  failureClassification: "PRODUCT_DEFECT",
                },
                "Rejection not shown",
              ),
        ];
      },
    },
    // --- valid sign-in ---
    {
      key: "valid-start",
      step: (s) => [
        call(
          "mk-valid-start",
          "test_update_case",
          { caseId: kase(s, "valid")!, state: "running" },
          "Start case",
        ),
      ],
    },
    {
      key: "valid-run",
      step: (s) => {
        const lf = loginForm(s.lastObservation);
        if (!lf) return null;
        return [
          call(
            "mk-valid-user",
            "browser_fill",
            { elementId: lf.user.id, secretRef: "username" },
            "Enter the stored test account",
          ),
          call(
            "mk-valid-pass",
            "browser_fill",
            { elementId: lf.pass.id, secretRef: "password" },
            "Enter the stored password",
          ),
          call("mk-valid-click", "browser_click", { elementId: lf.submit.id }, "Sign in"),
        ];
      },
    },
    {
      key: "valid-otp",
      step: (s) => {
        const after = obsAfter(s, "mk-valid-click") ?? s.lastObservation;
        const cf = codeForm(after);
        if (!cf) return null;
        return [
          call(
            "mk-disc-otp",
            "test_add_discovery",
            {
              kind: "step",
              title: "One-time verification code after sign-in",
              detail: `Field "${cf.field.name}"`,
              confidence: "high",
            },
            "Record the verification step",
          ),
          call(
            "mk-otp-ask",
            "control_request_user_input",
            {
              kind: "otp",
              prompt: `The application asks for a verification code ("${cf.field.name}"). Take control, enter the code, submit it, then return control.`,
            },
            "A human must enter the code",
          ),
        ];
      },
    },
    {
      // The user sent the code in chat: the runtime holds it as a secret the mock fills by reference.
      key: "valid-otp-chat",
      step: (s) => {
        const ref = out<{ secretRef?: string }>(s, "mk-otp-ask")?.secretRef;
        const cf = codeForm(obsAfter(s, "mk-otp-ask"));
        if (!ref || !cf) return null;
        return [
          call("mk-otp-fill", "browser_fill", { elementId: cf.field.id, secretRef: ref }, "Enter the code"),
          call("mk-otp-submit", "browser_click", { elementId: cf.submit.id }, "Submit the code"),
        ];
      },
    },
    {
      key: "valid-verify",
      step: (s) => {
        const obs = s.lastObservation;
        const out1 = signOut(obs);
        const still = loginForm(obs) ?? codeForm(obs);
        if (still && !out1)
          return [
            call("mk-valid-shot", "evidence_capture", { title: "Sign-in did not complete" }, "Evidence"),
            call(
              "mk-valid-assert",
              "test_record_assertion",
              {
                caseId: kase(s, "valid")!,
                description: "Signed-in area is reached",
                check: { type: "element_role_present", role: "button", name: "Sign out" },
              },
              "Verify",
            ),
          ];
        return [
          call("mk-valid-shot", "evidence_capture", { title: "Signed in" }, "Evidence"),
          call(
            "mk-valid-assert",
            "test_record_assertion",
            {
              caseId: kase(s, "valid")!,
              description: "A sign-out control is visible",
              check: { type: "element_present", elementId: out1!.id },
            },
            "Verify signed in",
          ),
          call(
            "mk-valid-assert2",
            "test_record_assertion",
            {
              caseId: kase(s, "valid")!,
              description: "Sign-in page is no longer shown",
              check: {
                type: "url_not_contains",
                value: new URL(s.pages.keys().next().value ?? "http://x/login").pathname,
              },
            },
            "Verify navigation",
          ),
        ];
      },
    },
    {
      key: "valid-result",
      step: (s) => {
        const a = out<{ passed?: boolean; actual?: string }>(s, "mk-valid-assert");
        const b = s.results.has("mk-valid-assert2")
          ? out<{ passed?: boolean }>(s, "mk-valid-assert2")
          : { passed: false };
        const blockedOnOtp =
          s.results.get("mk-otp-ask") && out<{ completed?: boolean }>(s, "mk-otp-ask")?.completed === false;
        if (blockedOnOtp)
          return [
            call(
              "mk-valid-result",
              "test_record_result",
              {
                caseId: kase(s, "valid")!,
                status: "BLOCKED",
                blocker: "The one-time verification code was not provided",
              },
              "Cannot continue without the code",
            ),
          ];
        return [
          a?.passed && b?.passed
            ? call(
                "mk-valid-result",
                "test_record_result",
                { caseId: kase(s, "valid")!, status: "PASS" },
                "Signed in",
              )
            : call(
                "mk-valid-result",
                "test_record_result",
                {
                  caseId: kase(s, "valid")!,
                  status: "FAIL",
                  actual: a?.actual ?? "The signed-in area was not reached",
                  failureClassification: "UNKNOWN",
                },
                "Not signed in",
              ),
        ];
      },
    },
    // --- sign out (dependent) ---
    {
      key: "logout-plan",
      step: (s) => {
        if (!signOut(s.lastObservation)) return null;
        return [
          call(
            "mk-disc-logout",
            "test_add_discovery",
            { kind: "action", title: "Sign out", confidence: "high" },
            "Record",
          ),
          call(
            "mk-case-logout",
            "test_create_case",
            {
              suiteId: suite(s)!,
              title: "Sign out returns to the sign-in page",
              objective: "Session end",
              expected: "The sign-in form is shown again",
              dependsOn: [kase(s, "valid")!],
              priority: "P1",
              severity: "major",
            },
            "Newly discovered capability",
          ),
        ];
      },
    },
    {
      key: "logout-run",
      step: (s) => {
        const id = kase(s, "logout");
        const so = signOut(s.lastObservation);
        if (!id || !so || out<{ status?: string }>(s, "mk-valid-result")?.status !== "PASS") return null;
        return [
          call("mk-logout-start", "test_update_case", { caseId: id, state: "running" }, "Start"),
          call("mk-logout-click", "browser_click", { elementId: so.id }, "Sign out"),
        ];
      },
    },
    {
      key: "logout-verify",
      step: (s) => {
        const id = kase(s, "logout");
        if (!id || !s.results.has("mk-logout-click")) return null;
        const lf = loginForm(s.lastObservation);
        return [
          call("mk-logout-shot", "evidence_capture", { title: "After sign out" }, "Evidence"),
          call(
            "mk-logout-assert",
            "test_record_assertion",
            {
              caseId: id,
              description: "Sign-in form is shown",
              check: lf
                ? { type: "element_present", elementId: lf.pass.id }
                : { type: "element_role_present", role: "textbox", name: "Password" },
            },
            "Verify",
          ),
        ];
      },
    },
    {
      key: "logout-result",
      step: (s) => {
        const id = kase(s, "logout");
        if (!id || !s.results.has("mk-logout-assert")) return null;
        const a = out<{ passed?: boolean; actual?: string }>(s, "mk-logout-assert");
        return [
          a?.passed
            ? call("mk-logout-result", "test_record_result", { caseId: id, status: "PASS" }, "Signed out")
            : call(
                "mk-logout-result",
                "test_record_result",
                {
                  caseId: id,
                  status: "FAIL",
                  actual: a?.actual ?? "Still signed in",
                  failureClassification: "PRODUCT_DEFECT",
                },
                "Not signed out",
              ),
        ];
      },
    },
    {
      // Something later runs should know, derived only from what was observed: sign-in needs a person for a code.
      key: "remember-otp",
      step: (s) => {
        if (!s.results.has("mk-disc-otp")) return null;
        return [
          call(
            "mk-memory-otp",
            "memory_propose",
            {
              type: "environment",
              key: "Sign-in verification code",
              value:
                "After the password, sign-in asks for a one-time verification code; a person has to enter it.",
            },
            "Worth knowing for future runs",
          ),
        ];
      },
    },
    {
      key: "finish",
      step: () => [
        call(
          "mk-finish",
          "test_finish",
          { summary: "Sign-in flow explored and tested." },
          "All planned cases handled",
        ),
      ],
    },
    {
      key: "complete",
      step: () => [
        call("mk-complete", "control_complete", { summary: "Completed the sign-in flow test." }, "Done"),
      ],
    },
  ];
}

/**
 * Asks the user for sign-in details when a login form is on the page and the run has no stored secrets for it. The
 * answer becomes the secretRefs "username" and "password" in the run state.
 */
function credentialsStep(prefix: string): { key: string; step: Step } {
  return {
    key: `${prefix}-credentials`,
    step: (s, req) => {
      if (req.context.secretRefs.includes("password") || !loginForm(s.lastObservation)) return null;
      return [
        call(
          `${prefix}-credentials`,
          "control_request_user_input",
          { kind: "credentials", prompt: "Sign-in details are needed for this site. Enter a test account." },
          "Ask for a test account",
        ),
      ];
    },
  };
}

/** Steps shared by non-login goals: sign in when blocked by a login form. */
function signInSteps(prefix: string): { key: string; step: Step }[] {
  return [
    credentialsStep(prefix),
    {
      key: `${prefix}-login`,
      step: (s) => {
        const lf = loginForm(s.lastObservation);
        if (!lf) return null;
        return [
          call(
            `${prefix}-login-user`,
            "browser_fill",
            { elementId: lf.user.id, secretRef: "username" },
            "Sign in to reach the application",
          ),
          call(
            `${prefix}-login-pass`,
            "browser_fill",
            { elementId: lf.pass.id, secretRef: "password" },
            "Stored password",
          ),
          call(`${prefix}-login-click`, "browser_click", { elementId: lf.submit.id }, "Sign in"),
        ];
      },
    },
    {
      key: `${prefix}-otp`,
      step: (s) => {
        const cf = codeForm(s.lastObservation);
        if (!cf) return null;
        return [
          call(
            `${prefix}-otp-ask`,
            "control_request_user_input",
            {
              kind: "otp",
              prompt: `A verification code is required ("${cf.field.name}"). Take control, enter it, then return control.`,
            },
            "Human step",
          ),
        ];
      },
    },
  ];
}

/**
 * Exploration scenario for any non-login goal. Everything it targets comes from observations and the goal's words.
 */
/**
 * Quality checks on the start page and the public pages it links to (same host, at most three): accessibility,
 * visual comparison and performance. A page with accessibility violations fails its case; a visual baseline being
 * created is noted rather than counted as a pass of a comparison.
 */
function qualityScenario(): { key: string; step: Step }[] {
  const pages = (s: Replay, req: AgentRequest) => {
    const start = obsAfter(s, "mk-open");
    if (!start) return [];
    const host = (() => {
      try {
        return new URL(start.url).host;
      } catch {
        return "";
      }
    })();
    const linked = start.elements
      .filter((e) => e.role === "link" && e.href)
      .map((e) => e.href!)
      .filter((h) => {
        try {
          return new URL(h).host === host;
        } catch {
          return false;
        }
      });
    return [...new Set([start.url, ...linked])].slice(0, 3).filter((u) => u !== `${req.context.targetUrl}#`);
  };
  const kase = (s: Replay, i: number) => s.created.get(`mk-case-q${i}`);
  return [
    {
      key: "open",
      step: (_s, req) => [call("mk-open", "browser_open", { url: req.context.targetUrl }, "Open the target")],
    },
    {
      key: "plan",
      step: (s, req) => {
        const list = pages(s, req);
        if (!list.length)
          return [
            call(
              "mk-finish-nonav",
              "test_finish",
              { summary: "The start page could not be read." },
              "Nothing",
            ),
          ];
        return [
          call("mk-suite-quality", "test_create_suite", { title: "Quality checks" }, "Group the checks"),
        ];
      },
    },
    {
      key: "cases",
      step: (s, req) => {
        const suiteId = s.created.get("mk-suite-quality");
        return pages(s, req).map((url, i) =>
          call(
            `mk-case-q${i}`,
            "test_create_case",
            {
              suiteId,
              title: `Quality of ${new URL(url).pathname}`,
              objective: "Automated accessibility, visual and performance checks",
              expected: "No WCAG A/AA violations found by the automated audit",
            },
            "One case per page",
          ),
        );
      },
    },
    ...[0, 1, 2].flatMap((i) => [
      {
        key: `q${i}-run`,
        step: (s: Replay, req: AgentRequest) => {
          const url = pages(s, req)[i];
          if (!url || !kase(s, i)) return null;
          return [
            call(`mk-q${i}-start`, "test_update_case", { caseId: kase(s, i)!, state: "running" }, "Start"),
            call(`mk-q${i}-open`, "browser_open", { url }, "Open the page"),
            call(`mk-q${i}-a11y`, "check_accessibility", {}, "Accessibility audit"),
            call(
              `mk-q${i}-visual`,
              "check_visual",
              { name: "page", viewport: "desktop" },
              "Visual comparison",
            ),
            call(`mk-q${i}-perf`, "check_performance", { budgets: { loadMs: 5000 } }, "Performance timings"),
          ];
        },
      },
      {
        key: `q${i}-result`,
        step: (s: Replay, req: AgentRequest) => {
          if (!pages(s, req)[i] || !kase(s, i)) return null;
          const a = out<{ violationCount?: number; violations?: { id: string }[] }>(s, `mk-q${i}-a11y`);
          if (!a) return null;
          const violations = a.violationCount ?? 0;
          return [
            call(
              `mk-q${i}-assert`,
              "test_record_assertion",
              {
                caseId: kase(s, i)!,
                description: "The page is still shown after the checks",
                check: { type: "url_contains", value: new URL(pages(s, req)[i]!).pathname },
              },
              "Deterministic check",
            ),
            violations === 0
              ? call(
                  `mk-q${i}-result`,
                  "test_record_result",
                  { caseId: kase(s, i)!, status: "PASS" },
                  "No violations",
                )
              : call(
                  `mk-q${i}-result`,
                  "test_record_result",
                  {
                    caseId: kase(s, i)!,
                    status: "FAIL",
                    actual: `${violations} accessibility rule violation(s): ${(a.violations ?? []).map((v) => v.id).join(", ")}`,
                    failureClassification: "PRODUCT_DEFECT",
                  },
                  "Violations found",
                ),
          ];
        },
      },
    ]),
    {
      key: "finish",
      step: () => [call("mk-finish", "test_finish", { summary: "Quality checks recorded." }, "Done")],
    },
  ];
}

/** Addresses the goal names, in order. */
function goalUrls(goal: string): string[] {
  return [
    ...new Set([...goal.matchAll(/https?:\/\/[^\s<>"'`)\]]+/gi)].map((m) => m[0].replace(/[.,;:!?*]+$/, ""))),
  ];
}

/**
 * A goal that names several sites: one case per site, each opened and checked from what its page shows (it loads,
 * and its first heading is there). Generic like the rest of the mock: only the goal's addresses and observations.
 */
function sitesScenario(urls: string[]): { key: string; step: Step }[] {
  const host = (u: string) => new URL(u).host;
  const kase = (s: Replay, i: number) => s.created.get(`mk-case-site${i}`);
  return [
    {
      key: "plan",
      step: () => [
        call("mk-suite-sites", "test_create_suite", { title: "Sites in the brief" }, "Group the sites"),
      ],
    },
    {
      key: "cases",
      step: (s) =>
        urls.map((u, i) =>
          call(
            `mk-case-site${i}`,
            "test_create_case",
            {
              suiteId: s.created.get("mk-suite-sites"),
              title: `Site ${host(u)} loads`,
              objective: `Open ${u}`,
              expected: "The page loads and shows its heading",
            },
            "One case per site",
          ),
        ),
    },
    ...urls.flatMap((u, i) => [
      {
        key: `site${i}-run`,
        step: (s: Replay) =>
          kase(s, i)
            ? [
                call(
                  `mk-site${i}-start`,
                  "test_update_case",
                  { caseId: kase(s, i)!, state: "running" },
                  "Start",
                ),
                call(`mk-site${i}-open`, "browser_open", { url: u }, "Open the site"),
              ]
            : null,
      },
      {
        key: `site${i}-result`,
        step: (s: Replay) => {
          const id = kase(s, i);
          const opened = s.results.get(`mk-site${i}-open`);
          if (!id || !opened) return null;
          if (!opened.ok)
            return [
              call(
                `mk-site${i}-result`,
                "test_record_result",
                { caseId: id, status: "BLOCKED", blocker: opened.error ?? "the site did not open" },
                "Could not open",
              ),
            ];
          const obs = obsAfter(s, `mk-site${i}-open`);
          const heading = obs?.headings[0];
          return [
            call(`mk-site${i}-ev`, "evidence_capture", { title: `Site ${host(u)}` }, "Evidence"),
            call(
              `mk-site${i}-assert`,
              "test_record_assertion",
              {
                caseId: id,
                description: "The page shows its heading",
                check: heading
                  ? { type: "text_present", text: heading }
                  : { type: "url_contains", value: host(u) },
              },
              "Deterministic check",
            ),
            call(`mk-site${i}-result`, "test_record_result", { caseId: id, status: "PASS" }, "Loaded"),
          ];
        },
      },
    ]),
    {
      key: "finish",
      step: () => [call("mk-finish", "test_finish", { summary: `Checked ${urls.length} sites.` }, "Done")],
    },
  ];
}

function exploreScenario(goal: string): { key: string; step: Step }[] {
  const kw = goalKeywords(goal);
  const matches = (text: string) => kw.some((k) => norm(text).includes(k));
  const suite = (s: Replay) => s.created.get("mk-suite-explore");
  const kase = (s: Replay, n: string) => s.created.get(`mk-case-${n}`);
  const navLink = (obs?: BrowserObservation) =>
    obs?.elements.find(
      (e) => e.role === "link" && matches(e.name) && !/new|create|add|export|download/i.test(e.name),
    );
  const detailLink = (obs?: BrowserObservation) =>
    obs?.elements.find((e) => e.role === "link" && /[A-Z]{2,}-?\d{2,}|#\d+/.test(e.name));
  const createLink = (obs?: BrowserObservation) =>
    obs?.elements.find(
      (e) => (e.role === "link" || e.role === "button") && /\b(new|create|add)\b/i.test(e.name),
    );
  const downloadLink = (obs?: BrowserObservation) =>
    obs?.elements.find(
      (e) => (e.role === "link" || e.role === "button") && /export|download|csv|invoice|pdf/i.test(e.name),
    );
  const actionButton = (obs?: BrowserObservation) =>
    obs?.elements.find(
      (e) =>
        e.role === "button" &&
        e.enabled &&
        /mark as|change status|approve|confirm|move to|set status/i.test(e.name),
    );
  // The latest full observation of the list page (the one reached via navigation), if still in history.
  const listPage = (s: Replay) => {
    const url = out<{ observation?: { url?: string } }>(s, "mk-nav-click")?.observation?.url;
    return url ? s.pages.get(url) : undefined;
  };
  const listUrl = (s: Replay) => out<{ observation?: { url?: string } }>(s, "mk-nav-click")?.observation?.url;
  const statusText = (obs?: BrowserObservation) => obs?.visibleText.find((t) => /^status\b/i.test(t));

  return [
    {
      key: "open",
      step: (_s, req) => [call("mk-open", "browser_open", { url: req.context.targetUrl }, "Open the target")],
    },
    ...signInSteps("mk-ex"),
    {
      key: "nav",
      step: (s) => {
        if (s.results.has("mk-nav-click")) return null;
        const link = navLink(s.lastObservation);
        if (!link)
          return [
            call(
              "mk-finish-nonav",
              "test_finish",
              { summary: `No navigation matching "${kw.join(", ")}" was found.` },
              "Nothing matched the goal",
            ),
          ];
        return [
          call(
            "mk-disc-nav",
            "test_add_discovery",
            { kind: "navigation", title: `Navigation: ${link.name}`, confidence: "high" },
            "Navigation entry relevant to the goal",
          ),
          call("mk-nav-click", "browser_click", { elementId: link.id }, `Open "${link.name}"`),
        ];
      },
    },
    {
      key: "list",
      step: (s) => {
        const obs = listPage(s);
        if (!obs) return null;
        const rows = obs.elements.filter((e) => e.role === "link" && /[A-Z]{2,}-?\d{2,}|#\d+/.test(e.name));
        const calls = [
          call(
            "mk-disc-list",
            "test_add_discovery",
            {
              kind: "page",
              title: `List page: ${obs.headings[0] ?? obs.title}`,
              detail: `${rows.length} record link(s) visible`,
              url: obs.url,
              confidence: "high",
            },
            "Record the list page",
          ),
          call(
            "mk-suite-explore",
            "test_create_suite",
            { title: `${obs.headings[0] ?? "Feature"} workflow`, objective: `Discovered from goal: ${goal}` },
            "Suite for the discovered area",
          ),
        ];
        const filter = obs.elements.find((e) => e.role === "combobox" && (e.options?.length ?? 0) > 2);
        if (filter)
          calls.push(
            call(
              "mk-disc-statuses",
              "test_add_discovery",
              {
                kind: "states",
                title: `Statuses: ${(filter.options ?? []).filter((o) => !/^all/i.test(o)).join(" → ")}`,
                detail: `From the "${filter.name}" filter`,
                confidence: "medium",
              },
              "Statuses visible as filter options",
            ),
          );
        return calls;
      },
    },
    {
      key: "plan",
      step: (s) => {
        const sid = suite(s);
        const obs = listPage(s);
        if (!sid || !obs) return null;
        const calls = [
          call(
            "mk-case-list",
            "test_create_case",
            {
              suiteId: sid,
              title: "List page shows records",
              objective: "Records are listed",
              expected: "At least one record is listed",
              discoveryIds: [s.created.get("mk-disc-list")].filter(Boolean),
            },
            "Case for the list",
          ),
        ];
        if (detailLink(obs))
          calls.push(
            call(
              "mk-case-detail",
              "test_create_case",
              {
                suiteId: sid,
                title: "Record detail opens from the list",
                objective: "Navigate to a record",
                expected: "The detail page shows the record identifier and its status",
              },
              "Case for the detail page",
            ),
          );
        if (createLink(obs))
          calls.push(
            call(
              "mk-case-create-neg",
              "test_create_case",
              {
                suiteId: sid,
                title: "Creation form rejects an empty submission",
                objective: "Required-field validation",
                expected: "The form is not accepted and a validation message is shown",
              },
              "Negative creation case",
            ),
          );
        if (createLink(obs))
          calls.push(
            call(
              "mk-case-create",
              "test_create_case",
              {
                suiteId: sid,
                title: "Create a record with an attachment",
                objective: "Creation with upload",
                expected: "A confirmation is shown and the new record appears",
              },
              "Positive creation case",
            ),
          );
        if (downloadLink(obs))
          calls.push(
            call(
              "mk-case-export",
              "test_create_case",
              {
                suiteId: sid,
                title: "Export downloads a file",
                objective: "Download",
                expected: "A non-empty file is downloaded",
              },
              "Download case",
            ),
          );
        return calls;
      },
    },
    // list
    {
      key: "list-run",
      step: (s) =>
        kase(s, "list")
          ? [
              call(
                "mk-list-start",
                "test_update_case",
                { caseId: kase(s, "list")!, state: "running" },
                "Start",
              ),
              call("mk-list-inspect", "browser_inspect", { scope: "visible_page" }, "Look at the list"),
              call("mk-list-shot", "evidence_capture", { title: "List page" }, "Evidence"),
            ]
          : null,
    },
    {
      key: "list-assert",
      step: (s) => {
        const row = detailLink(listPage(s));
        if (!kase(s, "list")) return null;
        return [
          call(
            "mk-list-assert",
            "test_record_assertion",
            {
              caseId: kase(s, "list")!,
              description: "A record link is listed",
              check: row
                ? { type: "element_present", elementId: row.id }
                : { type: "element_role_present", role: "link", name: "__none__" },
            },
            "Verify",
          ),
        ];
      },
    },
    {
      key: "list-result",
      step: (s) =>
        kase(s, "list")
          ? [resultFrom(s, "mk-list-assert", kase(s, "list")!, "mk-list-result", "No records listed")]
          : null,
    },
    // detail
    {
      key: "detail-run",
      step: (s) => {
        const id = kase(s, "detail");
        const link = detailLink(s.lastObservation);
        if (!id || !link) return null;
        return [
          call("mk-detail-start", "test_update_case", { caseId: id, state: "running" }, "Start"),
          call(
            "mk-detail-click",
            "browser_click",
            { elementId: link.id, targetName: link.name },
            `Open ${link.name}`,
          ),
        ];
      },
    },
    {
      key: "detail-verify",
      step: (s) => {
        const id = kase(s, "detail");
        if (!id || !s.results.has("mk-detail-click")) return null;
        const obs = s.lastObservation;
        const st = statusText(obs);
        const action = actionButton(obs);
        const calls = [
          call("mk-detail-shot", "evidence_capture", { title: "Record detail" }, "Evidence"),
          call(
            "mk-detail-assert",
            "test_record_assertion",
            {
              caseId: id,
              description: "Detail shows a status",
              check: { type: "text_present", text: st ?? "Status" },
            },
            "Verify",
          ),
          call(
            "mk-disc-detail",
            "test_add_discovery",
            {
              kind: "page",
              title: `Detail page: ${obs?.headings[0] ?? obs?.title}`,
              detail: st ?? "",
              url: obs?.url,
              confidence: "high",
            },
            "Record the detail page",
          ),
        ];
        if (action)
          calls.push(
            call(
              "mk-disc-action",
              "test_add_discovery",
              { kind: "action", title: `Action: ${action.name}`, detail: st ?? "", confidence: "high" },
              "Record the state-changing action",
            ),
          );
        return calls;
      },
    },
    {
      key: "detail-result",
      step: (s) =>
        kase(s, "detail") && s.results.has("mk-detail-assert")
          ? [resultFrom(s, "mk-detail-assert", kase(s, "detail")!, "mk-detail-result", "Status not shown")]
          : null,
    },
    // transition (newly discovered)
    {
      key: "transition-plan",
      step: (s) => {
        const action = actionButton(s.lastObservation);
        if (!action || !suite(s)) return null;
        return [
          call(
            "mk-case-transition",
            "test_create_case",
            {
              suiteId: suite(s)!,
              title: `State change: ${action.name}`,
              objective: "A discovered status transition takes effect",
              expected: `After "${action.name}" the record shows the new status`,
              dependsOn: [kase(s, "detail")].filter(Boolean),
              discoveryIds: [s.created.get("mk-disc-action")].filter(Boolean),
            },
            "Newly discovered capability",
          ),
        ];
      },
    },
    {
      key: "transition-run",
      step: (s) => {
        const id = kase(s, "transition");
        const action = actionButton(s.lastObservation);
        if (!id || !action) return null;
        return [
          call("mk-tr-start", "test_update_case", { caseId: id, state: "running" }, "Start"),
          call(
            "mk-tr-click",
            "browser_click",
            { elementId: action.id, targetName: action.name },
            `Perform "${action.name}"`,
          ),
        ];
      },
    },
    {
      key: "transition-verify",
      step: (s) => {
        const id = kase(s, "transition");
        const r = s.results.get("mk-tr-click");
        if (!id || !r) return null;
        if (!r.ok) {
          const denied = /denied|rejected by the user|not approved/i.test(r.error ?? "");
          return [
            call(
              "mk-tr-result",
              "test_record_result",
              denied
                ? { caseId: id, status: "SKIPPED", skipBasis: "policy", reason: r.error ?? "not permitted" }
                : { caseId: id, status: "BLOCKED", blocker: r.error ?? "action failed" },
              "Action did not run",
            ),
          ];
        }
        const before = statusText(obsAfter(s, "mk-detail-click"));
        const target = ((r.output as { targetName?: string })?.targetName ?? "")
          .replace(/^mark as\s+/i, "")
          .trim();
        return [
          call("mk-tr-shot", "evidence_capture", { title: "After status change" }, "Evidence"),
          call(
            "mk-tr-assert",
            "test_record_assertion",
            {
              caseId: id,
              description: `Status becomes ${target || "the next status"}`,
              check: { type: "text_present", text: target ? `Status: ${target}` : (before ?? "Status") },
            },
            "Verify the transition",
          ),
        ];
      },
    },
    {
      key: "transition-result",
      step: (s) =>
        kase(s, "transition") && s.results.has("mk-tr-assert") && !s.results.has("mk-tr-result")
          ? [resultFrom(s, "mk-tr-assert", kase(s, "transition")!, "mk-tr-result", "Status did not change")]
          : null,
    },
    {
      key: "transition-chain",
      step: (s) => {
        // Follow further transitions on the same record until one fails or none remain; each is a new case.
        const action = actionButton(s.lastObservation);
        const n = [...s.results.keys()].filter((k) => k.startsWith("mk-chain-click-")).length;
        const lastChain = n > 0 ? s.results.get(`mk-chain-result-${n}`) : s.results.get("mk-tr-result");
        if (
          !action ||
          !suite(s) ||
          n >= 4 ||
          !lastChain ||
          (lastChain.output as { status?: string })?.status !== "PASS"
        )
          return null;
        const i = n + 1;
        if (!s.created.get(`mk-case-chain-${i}`))
          return [
            call(
              `mk-case-chain-${i}`,
              "test_create_case",
              {
                suiteId: suite(s)!,
                title: `State change: ${action.name}`,
                objective: "Further discovered transition",
                expected: `After "${action.name}" the record shows the new status`,
              },
              "Newly discovered transition",
            ),
          ];
        return null;
      },
    },
    {
      key: "transition-chain-run",
      step: (s) => {
        const pending = [...s.created.keys()]
          .filter((k) => k.startsWith("mk-case-chain-"))
          .find((k) => !s.results.has(`mk-chain-result-${k.split("-").pop()}`));
        if (!pending) return null;
        const i = pending.split("-").pop()!;
        const id = s.created.get(pending)!;
        const click = s.results.get(`mk-chain-click-${i}`);
        if (!click) {
          const action = actionButton(s.lastObservation);
          if (!action)
            return [
              call(
                `mk-chain-result-${i}`,
                "test_record_result",
                { caseId: id, status: "NOT_TESTED", reason: "The action was no longer available" },
                "Gone",
              ),
            ];
          return [
            call(`mk-chain-start-${i}`, "test_update_case", { caseId: id, state: "running" }, "Start"),
            call(
              `mk-chain-click-${i}`,
              "browser_click",
              { elementId: action.id, targetName: action.name },
              `Perform "${action.name}"`,
            ),
          ];
        }
        if (!click.ok)
          return [
            call(
              `mk-chain-result-${i}`,
              "test_record_result",
              { caseId: id, status: "BLOCKED", blocker: click.error ?? "action failed" },
              "Action did not run",
            ),
          ];
        if (!s.results.has(`mk-chain-assert-${i}`)) {
          const obs = s.lastObservation;
          const problem =
            (obs?.headings[0] && /error|went wrong|failed/i.test(obs.headings.join(" "))) ||
            /\b5\d\d\b/.test(obs?.visibleText.join(" ") ?? "");
          const target =
            (click.output as { targetName?: string })?.targetName?.replace(/^mark as\s+/i, "") ?? "";
          return [
            call(
              `mk-chain-shot-${i}`,
              "evidence_capture",
              { title: problem ? "Error after status change" : "After status change" },
              "Evidence",
            ),
            call(`mk-chain-net-${i}`, "evidence_failed_requests", {}, "Check the network"),
            call(
              `mk-chain-assert-${i}`,
              "test_record_assertion",
              {
                caseId: id,
                description: `Status becomes ${target}`,
                check: { type: "text_present", text: `Status: ${target}` },
              },
              "Verify",
            ),
          ];
        }
        const a = out<{ passed?: boolean; actual?: string }>(s, `mk-chain-assert-${i}`);
        if (a?.passed)
          return [
            call(`mk-chain-result-${i}`, "test_record_result", { caseId: id, status: "PASS" }, "Changed"),
          ];
        const failed = out<{ entries?: { status?: number }[] }>(s, `mk-chain-net-${i}`)?.entries ?? [];
        const server = failed.some((f) => (f.status ?? 0) >= 500);
        return [
          call(
            `mk-chain-result-${i}`,
            "test_record_result",
            {
              caseId: id,
              status: "FAIL",
              actual: `${a?.actual ?? "status unchanged"}${server ? "; the server answered with an HTTP 5xx error" : ""}`,
              failureClassification: server ? "PRODUCT_DEFECT" : "UNKNOWN",
            },
            "Investigated: server error",
          ),
        ];
      },
    },
    // creation negative
    {
      key: "create-neg-nav",
      step: (s) => {
        const id = kase(s, "create-neg");
        if (!id) return null;
        return [
          call("mk-cn-start", "test_update_case", { caseId: id, state: "running" }, "Start"),
          call("mk-cn-list", "browser_open", { url: listUrl(s) }, "Back to the list"),
        ];
      },
    },
    {
      key: "create-neg-open",
      step: (s) => {
        if (!kase(s, "create-neg")) return null;
        const link = createLink(s.lastObservation);
        if (!link) return null;
        return [
          call(
            "mk-cn-open",
            "browser_click",
            { elementId: link.id, targetName: link.name },
            `Open "${link.name}"`,
          ),
        ];
      },
    },
    {
      key: "create-neg-submit",
      step: (s) => {
        const id = kase(s, "create-neg");
        const opened = s.results.get("mk-cn-open");
        if (!id || !opened) return null;
        if (!opened.ok)
          return [
            call(
              "mk-cn-result",
              "test_record_result",
              /denied|rejected/i.test(opened.error ?? "")
                ? { caseId: id, status: "SKIPPED", skipBasis: "policy", reason: opened.error }
                : { caseId: id, status: "BLOCKED", blocker: opened.error ?? "the form did not open" },
              "Form not reachable",
            ),
          ];
        const obs = s.lastObservation;
        const form = obs?.forms.find((f) => f.submitIds.length > 0 && isDataForm(f));
        if (!form) return null;
        const submit = obs!.elements.find((e) => form.submitIds.includes(e.id))!;
        const fields = obs!.elements.filter((e) => form.fieldIds.includes(e.id));
        return [
          call(
            "mk-disc-createform",
            "test_add_discovery",
            {
              kind: "form",
              title: `Creation form: ${form.name}`,
              detail: `Fields: ${fields.map((f) => `${f.name}${f.required ? " (required)" : ""}`).join(", ")}`,
              url: obs!.url,
              confidence: "high",
            },
            "Record the form",
          ),
          call(
            "mk-cn-click",
            "browser_click",
            { elementId: submit.id, targetName: submit.name },
            "Submit the empty form",
          ),
        ];
      },
    },
    {
      key: "create-neg-verify",
      step: (s) => {
        const id = kase(s, "create-neg");
        if (!id || !s.results.has("mk-cn-click")) return null;
        const obs = s.lastObservation;
        const stayed = obs?.forms.some(isDataForm);
        return [
          call("mk-cn-shot", "evidence_capture", { title: "After empty submission" }, "Evidence"),
          call(
            "mk-cn-assert",
            "test_record_assertion",
            {
              caseId: id,
              description: "The form is still shown (submission not accepted)",
              check: stayed
                ? {
                    type: "element_present",
                    elementId: obs!.elements.find((e) =>
                      obs!.forms.find(isDataForm)?.submitIds.includes(e.id),
                    )!.id,
                  }
                : { type: "text_present", text: "required" },
            },
            "Verify",
          ),
        ];
      },
    },
    {
      key: "create-neg-result",
      step: (s) =>
        kase(s, "create-neg") && s.results.has("mk-cn-assert")
          ? [resultFrom(s, "mk-cn-assert", kase(s, "create-neg")!, "mk-cn-result", "Empty form was accepted")]
          : null,
    },
    // creation positive with upload
    {
      key: "create-fill",
      step: (s, req) => {
        const id = kase(s, "create");
        if (!id || s.results.has("mk-c-submit")) return null;
        const obs = s.lastObservation;
        const form = obs?.forms.find(isDataForm);
        const openRes = s.results.get("mk-cn-open");
        if (!form && openRes && !openRes.ok && /denied|rejected/i.test(openRes.error ?? ""))
          return [
            call(
              "mk-c-result",
              "test_record_result",
              { caseId: id, status: "SKIPPED", skipBasis: "policy", reason: openRes.error },
              "Not permitted here",
            ),
          ];
        if (!form)
          return [
            call(
              "mk-c-result",
              "test_record_result",
              { caseId: id, status: "BLOCKED", blocker: "The creation form was not reachable" },
              "Blocked",
            ),
          ];
        const fields = obs!.elements.filter((e) => form.fieldIds.includes(e.id));
        const calls: ToolCall[] = [
          call("mk-c-start", "test_update_case", { caseId: id, state: "running" }, "Start"),
        ];
        let n = 0;
        for (const f of fields) {
          n++;
          if (f.inputType === "file") continue;
          if (f.role === "textbox" || f.tag === "textarea") {
            const value =
              f.inputType === "number"
                ? /total|amount|price/i.test(f.name)
                  ? "42.50"
                  : "3"
                : f.tag === "textarea"
                  ? "Created by automated QA"
                  : `QA-AUTO ${f.name}`;
            calls.push(
              call(`mk-c-fill-${n}`, "browser_fill", { elementId: f.id, value }, `Fill "${f.name}"`),
            );
          }
        }
        const fileField = fields.find((f) => f.inputType === "file");
        const fixture = req.context.fixtures.find((x) => /csv|pdf|png/i.test(x.mimeType));
        if (fileField && fixture)
          calls.push(
            call(
              "mk-c-upload",
              "file_upload",
              { elementId: fileField.id, fixtureId: fixture.id },
              `Attach fixture ${fixture.name}`,
            ),
          );
        return calls;
      },
    },
    {
      key: "create-submit",
      step: (s) => {
        if (!kase(s, "create") || !s.results.has("mk-c-start") || s.results.has("mk-c-result")) return null;
        const obs = s.lastObservation;
        const form = obs?.forms.find(isDataForm);
        const submit = form && obs!.elements.find((e) => form.submitIds.includes(e.id));
        if (!submit) return null;
        return [
          call(
            "mk-c-submit",
            "browser_click",
            { elementId: submit.id, targetName: submit.name },
            `Submit "${submit.name}"`,
          ),
        ];
      },
    },
    {
      key: "create-verify",
      step: (s) => {
        const id = kase(s, "create");
        const r = s.results.get("mk-c-submit");
        if (!id || !r || s.results.has("mk-c-result")) return null;
        if (!r.ok)
          return [
            call(
              "mk-c-result",
              "test_record_result",
              /denied|rejected|not approved/i.test(r.error ?? "")
                ? { caseId: id, status: "SKIPPED", skipBasis: "policy", reason: r.error }
                : { caseId: id, status: "BLOCKED", blocker: r.error ?? "submit failed" },
              "Did not run",
            ),
          ];
        const confirmation = s.lastObservation?.visibleText.find((t) => /created|saved|success/i.test(t));
        return [
          call("mk-c-shot", "evidence_capture", { title: "After creation" }, "Evidence"),
          call(
            "mk-c-assert",
            "test_record_assertion",
            {
              caseId: id,
              description: "A confirmation message is shown",
              check: { type: "text_present", text: confirmation ?? "created" },
            },
            "Verify",
          ),
          call(
            "mk-c-data",
            "test_note_created_data",
            {
              description: `Record created by this run via "${s.lastObservation?.title}" (${confirmation ?? "no confirmation text"})`,
            },
            "Track created test data",
          ),
        ];
      },
    },
    {
      key: "create-result",
      step: (s) =>
        kase(s, "create") && s.results.has("mk-c-assert") && !s.results.has("mk-c-result")
          ? [resultFrom(s, "mk-c-assert", kase(s, "create")!, "mk-c-result", "No confirmation")]
          : null,
    },
    // export
    {
      key: "export-run",
      step: (s) => {
        const id = kase(s, "export");
        if (!id || s.results.has("mk-ex-dl")) return null;
        const link = downloadLink(s.lastObservation);
        const start = call("mk-ex-start", "test_update_case", { caseId: id, state: "running" }, "Start");
        if (!link)
          return [start, call("mk-ex-back", "browser_open", { url: listUrl(s) }, "Back to the list")].filter(
            (c) => !s.results.has(c.id),
          );
        return [
          start,
          call("mk-ex-shot", "evidence_capture", { title: "Before export" }, "Evidence"),
          call(
            "mk-ex-dl",
            "file_wait_for_download",
            { elementId: link.id, targetName: link.name },
            `Click "${link.name}" and wait for the download`,
          ),
        ].filter((c) => !s.results.has(c.id));
      },
    },
    {
      key: "export-verify",
      step: (s) => {
        const id = kase(s, "export");
        const d = s.results.get("mk-ex-dl");
        if (!id || !d || s.results.has("mk-ex-result")) return null;
        if (!d.ok)
          return [
            call(
              "mk-ex-result",
              "test_record_result",
              {
                caseId: id,
                status: /denied|rejected/i.test(d.error ?? "") ? "SKIPPED" : "BLOCKED",
                ...(/denied|rejected/i.test(d.error ?? "")
                  ? { skipBasis: "policy", reason: d.error }
                  : { blocker: d.error }),
              },
              "Download did not happen",
            ),
          ];
        const dl = d.output as { downloadId: string };
        return [
          call("mk-ex-inspect", "file_inspect_download", { downloadId: dl.downloadId }, "Analyse the file"),
          call(
            "mk-ex-assert",
            "test_record_assertion",
            {
              caseId: id,
              description: "Downloaded file is not empty",
              check: { type: "download_min_size", downloadId: dl.downloadId, bytes: 10 },
            },
            "Verify",
          ),
        ];
      },
    },
    {
      key: "export-result",
      step: (s) =>
        kase(s, "export") && s.results.has("mk-ex-assert") && !s.results.has("mk-ex-result")
          ? [resultFrom(s, "mk-ex-assert", kase(s, "export")!, "mk-ex-result", "File empty")]
          : null,
    },
    {
      key: "finish",
      step: () => [
        call(
          "mk-finish",
          "test_finish",
          { summary: "Discovered workflow explored; results recorded." },
          "Done",
        ),
      ],
    },
    {
      key: "complete",
      step: () => [call("mk-complete", "control_complete", { summary: "Exploration complete." }, "Done")],
    },
  ];
}

function resultFrom(s: Replay, assertId: string, caseId: string, id: string, failText: string): ToolCall {
  const a = out<{ passed?: boolean; actual?: string }>(s, assertId);
  return a?.passed
    ? call(id, "test_record_result", { caseId, status: "PASS" }, "Assertion passed")
    : call(
        id,
        "test_record_result",
        { caseId, status: "FAIL", actual: a?.actual ?? failText, failureClassification: "PRODUCT_DEFECT" },
        "Assertion failed",
      );
}

function mutationNote(request: AgentRequest) {
  const m = request.messages.findLast(
    (x) => x.role === "user" && /^The application restarted/.test(x.content),
  );
  return m?.role === "user" ? m.content : "";
}

/** Follow-ups in the same chat, numbered from 1; the newest one decides what to do once the original goal is done. */
function followUps(request: AgentRequest) {
  return request.messages.flatMap((m, i) =>
    m.role === "user" && m.content.startsWith(FOLLOW_UP_PREFIX) ? [{ index: i, text: m.content }] : [],
  );
}

/** Names of files attached anywhere in the chat so far. */
function attachedNames(request: AgentRequest) {
  return request.messages.flatMap((m) => (m.role === "user" ? (m.attachments ?? []).map((a) => a.name) : []));
}

/**
 * A follow-up: one case for the new request, run in a new tab so the original page stays open, then finish again.
 * Ids carry the follow-up number, so each follow-up runs its own steps once.
 */
function followUpScenario(n: number, text: string, request: AgentRequest): { key: string; step: Step }[] {
  const id = (k: string) => `mk-fu${n}-${k}`;
  const ask = text.slice(FOLLOW_UP_PREFIX.length).trim().split("\n")[0]!.slice(0, 150);
  const files = attachedNames(request);
  const caseId = (s: Replay) => s.created.get(`mk-case-fu${n}`);
  return [
    {
      key: id("plan"),
      step: () => [
        call(`mk-suite-fu${n}`, "test_create_suite", { title: `Follow-up ${n}` }, "Group the follow-up"),
      ],
    },
    {
      key: id("case"),
      step: (s) => [
        call(
          `mk-case-fu${n}`,
          "test_create_case",
          {
            suiteId: s.created.get(`mk-suite-fu${n}`),
            title: `Follow-up: ${ask}`.slice(0, 200),
            objective: files.length
              ? `${ask} — using the files attached in this chat: ${files.join(", ")}`.slice(0, 2000)
              : ask.padEnd(3, "."),
            expected: "The start page loads in a new tab",
          },
          "Plan the follow-up",
        ),
      ],
    },
    {
      key: id("run"),
      step: (s, req) => {
        if (!caseId(s)) return null;
        return [
          call(id("start"), "test_update_case", { caseId: caseId(s)!, state: "running" }, "Start"),
          call(id("tab"), "browser_new_tab", { url: req.context.targetUrl }, "Open the target in a new tab"),
        ];
      },
    },
    {
      key: id("verify"),
      step: (s) => {
        const obs = obsAfter(s, id("tab"));
        if (!caseId(s) || !obs) return null;
        return [
          call(id("shot"), "evidence_capture", { title: "Follow-up page" }, "Evidence"),
          call(
            id("assert"),
            "test_record_assertion",
            {
              caseId: caseId(s)!,
              description: "The page opened in the new tab",
              check: { type: "url_contains", value: new URL(obs.url).host },
            },
            "Verify",
          ),
        ];
      },
    },
    {
      key: id("result"),
      step: (s) => {
        if (!caseId(s) || !s.results.has(id("assert"))) return null;
        return [resultFrom(s, id("assert"), caseId(s)!, id("result"), "The page did not open")];
      },
    },
    {
      key: id("finish"),
      step: () => [call(id("finish"), "test_finish", { summary: `Follow-up ${n} handled.` }, "Done")],
    },
    {
      key: id("complete"),
      step: () => [
        call(
          id("complete"),
          "control_complete",
          {
            summary: `Follow-up ${n}: ${ask}${files.length ? ` (files from this chat: ${files.join(", ")})` : ""}.`,
          },
          "Done",
        ),
      ],
    },
  ];
}

function runSteps(steps: { key: string; step: Step }[], s: Replay, request: AgentRequest, text?: string) {
  for (const { step } of steps) {
    const calls = step(s, request);
    if (calls === null || calls === "done") continue;
    // Drop calls that already ran; if all ran, the step is done.
    const pending = calls.filter((c) => !s.results.has(c.id));
    if (pending.length === 0) continue;
    // Calls that reference ids not created yet (missing caseId) mean an earlier step failed; skip ahead.
    if (
      pending.some((c) =>
        Object.values((c.arguments ?? {}) as Record<string, unknown>).some(
          (v) => v === undefined || v === null,
        ),
      )
    )
      continue;
    return { type: "tool_calls" as const, text, calls: pending, usage: { inputTokens: 0, outputTokens: 0 } };
  }
  return undefined;
}

/** A message the user sent while the mock was working, if it is the newest message: acknowledged in text. */
function midRunNote(request: AgentRequest) {
  const last = request.messages.at(-1);
  if (last?.role !== "user" || !last.content.startsWith(MID_RUN_PREFIX)) return undefined;
  return `Noted your message: ${last.content.slice(MID_RUN_PREFIX.length).trim().split("\n")[0]!.slice(0, 200)}`;
}

/**
 * A general chat turn: optional command (quoted in backticks), optional web search, then a text answer built from
 * what the tools returned. Keyed by the follow-up number so each message in the chat gets its own steps.
 */
function chatTurn(n: number, text: string, request: AgentRequest, s: Replay): AgentResponse {
  const id = (k: string) => `mk-chat${n}-${k}`;
  const command = text.match(/`([^`]+)`/)?.[1];
  const tools = new Set(request.tools.map((t) => t.name));
  if (command && tools.has("system_run_command") && !s.results.has(id("cmd")))
    return {
      type: "tool_calls",
      text: "Running the command.",
      calls: [call(id("cmd"), "system_run_command", { command }, "Run what the user asked")],
    };
  const query = text.match(/\b(?:search(?: the web)?(?: for)?|look up)\s+(.+?)(?:[.?!]|$)/i)?.[1];
  if (query && tools.has("web_search") && !s.results.has(id("search")))
    return {
      type: "tool_calls",
      calls: [call(id("search"), "web_search", { query }, "Search the web")],
    };
  const parts: string[] = [];
  const cmd = s.results.get(id("cmd"));
  if (cmd)
    parts.push(
      cmd.ok
        ? `The command exited with ${(cmd.output as { exitCode: number | null }).exitCode}. Output:\n\n\`\`\`\n${(cmd.output as { output: string }).output.trim()}\n\`\`\``
        : `The command did not run: ${cmd.error}`,
    );
  const found = s.results.get(id("search"));
  if (found) {
    const results = found.ok ? (found.output as { results: { title: string; url: string }[] }).results : [];
    parts.push(
      results.length
        ? `Top results:\n${results.map((r) => `- [${r.title}](${r.url})`).join("\n")}`
        : `The search found nothing${found.ok ? "" : `: ${found.error}`}.`,
    );
  }
  if (!parts.length) parts.push(`You said: ${text.split("\n")[0]!.slice(0, 200)}`);
  return { type: "assistant_message", text: parts.join("\n\n"), usage: { inputTokens: 0, outputTokens: 0 } };
}

/**
 * In a QA team run the mock is one member at a time: it keeps the calls of its next step that the run state lists as
 * its own, and hands the turn to the member that owns the first call it may not make. Like the rest of the mock it
 * reads only the request (the run state's team), never which application is under test.
 */
function asMember(response: AgentResponse, request: AgentRequest): AgentResponse {
  const agent = request.context.agent;
  if (!agent || response.type !== "tool_calls") return response;
  const mine = new Set(agent.tools);
  const own: ToolCall[] = [];
  for (const c of response.calls) {
    if (!mine.has(c.name)) break;
    own.push(c);
  }
  if (own.length) return { ...response, calls: own };
  const first = response.calls[0]!;
  const owner = agent.team.find((m) => m.tools.includes(first.name));
  if (!owner) return response;
  const turn = request.messages.filter((m) => m.role === "assistant").length;
  return {
    type: "tool_calls",
    calls: [
      call(
        `mk-handoff-${turn}`,
        "agent_handoff",
        {
          to: owner.role,
          note: `Next: ${first.name}${first.reason ? ` (${first.reason})` : ""}.`,
          ...(typeof (first.arguments as { caseId?: unknown })?.caseId === "string"
            ? { caseId: (first.arguments as { caseId: string }).caseId }
            : {}),
        },
        `Hand off to the ${owner.label.toLowerCase()}`,
      ),
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function decide(request: AgentRequest): AgentResponse {
  return asMember(decideNext(request), request);
}

function decideNext(request: AgentRequest): AgentResponse {
  const s = replay(request);
  const fu = followUps(request);
  const latest = fu.at(-1);
  if (request.context.targetUrl === "about:blank") {
    const text = latest ? latest.text.slice(FOLLOW_UP_PREFIX.length).trim() : request.context.goal;
    return chatTurn(fu.length, text, request, s);
  }
  if (latest) {
    const r = runSteps(followUpScenario(fu.length, latest.text, request), s, request, midRunNote(request));
    return r ?? { type: "completion", summary: "done" };
  }
  const goal = request.context.goal;
  const sites = goalUrls(goal);
  const scenario = /\b(log ?in|sign ?in|login|authentication)\b/i.test(goal)
    ? loginScenario()
    : sites.length > 1
      ? sitesScenario(sites)
      : /\b(accessib\w*|a11y|wcag|visual|performance)\b/i.test(goal)
        ? qualityScenario()
        : exploreScenario(goal);
  // A finish/complete call means the scenario ended early.
  if (s.results.has("mk-complete")) return { type: "completion", summary: "done" };
  for (const id of ["mk-finish-nologin", "mk-finish-nonav"])
    if (s.results.has(id))
      return {
        type: "tool_calls",
        calls: [call("mk-complete", "control_complete", { summary: "Stopped: nothing to test." }, "Done")],
      };
  if (s.results.has("mk-finish"))
    return {
      type: "tool_calls",
      calls: [call("mk-complete", "control_complete", { summary: "Completed." }, "Done")],
    };

  // After a restart, element ids from before are stale: reopen the last page seen, then continue the script. Calls
  // answered "interrupted" count as not run, except a possibly-applied mutation, which is never repeated.
  const restartAt = request.messages.findLastIndex(
    (m) => m.role === "user" && /^The application restarted/.test(m.content),
  );
  if (restartAt >= 0) {
    const reopenId = `mk-reopen-${restartAt}`;
    if (!s.results.has(reopenId))
      return {
        type: "tool_calls",
        calls: [
          call(
            reopenId,
            "browser_open",
            { url: s.lastObservation?.url ?? request.context.targetUrl },
            "Reload the page after the restart to get current element ids",
          ),
        ],
      };
  }
  for (const [id, res] of s.results)
    if (!res.ok && /^interrupted:/.test(res.error ?? "") && !/may or may not/.test(mutationNote(request)))
      s.results.delete(id);

  const r = runSteps(
    scenario,
    s,
    request,
    midRunNote(request) ?? (s.turn === 0 ? `Starting: ${request.context.goal}` : undefined),
  );
  if (r) return r;
  return {
    type: "tool_calls",
    calls: [call("mk-finish", "test_finish", { summary: "No further steps." }, "Done")],
  };
}
