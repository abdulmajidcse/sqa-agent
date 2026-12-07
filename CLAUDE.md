# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

SQA Agent: an Electron desktop app in which an AI agent explores a target web app, plans and runs tests in an
embedded browser, and produces evidence-backed reports. The model decides what to do; the app is the controlled runtime
that validates, permits, executes and records every action. The model only calls registered tools with Zod-validated
arguments: no arbitrary page JavaScript or SQL. It also works as a general assistant (coding, questions, web search),
and there shell commands and file edits exist only as the mode-gated `system_*` tools described below.

Status: see `docs/ROADMAP.md` for implemented / partial / mocked / blocked work — keep it current. Every journey runs
end to end with the deterministic mock provider; the two live journeys have also passed through an Anthropic-compatible
gateway (OmniRoute) with the earlier native adapters, but not yet through the LangChain providers that replaced them,
nor against the first-party API. Keep the repo runnable (`pnpm verify` green) after every change.

## Commands

pnpm workspace (pnpm 12, Node ≥ 24). Node runs on the host for this project — Electron and its embedded browser need a
GUI, so the usual "Node in Docker" rule does not apply here.

```sh
pnpm install
pnpm dev                 # desktop app (electron-vite) — @sqa/desktop
pnpm demo                # local demo target used by integration/e2e tests — @sqa/demo-target
pnpm build               # production build of the desktop app
pnpm lint                # biome check (lint + format check)
pnpm format              # biome format --write
pnpm typecheck           # tsc --noEmit over the whole repo (root tsconfig.json)
pnpm test                # vitest "unit" project
pnpm test:integration    # vitest "integration" project (serial, 60s timeouts)
pnpm test:e2e            # builds, then Playwright Test drives the built Electron app (apps/desktop/e2e)
pnpm verify              # lint → typecheck → unit → integration → e2e
pnpm db:generate         # drizzle-kit migrations for packages/storage (bundled into migrations.generated.ts)
pnpm --filter @sqa/desktop package:dir    # unsigned/ad-hoc packaged app in apps/desktop/dist
pnpm --filter @sqa/desktop package:smoke  # launches the packaged app and checks it migrates
```

Single test: `pnpm vitest run --project unit packages/policy-engine/test/policy.test.ts`, or add `-t "<test name>"`.
Integration tests are named `*.int.test.ts`; everything else under `packages/*/test` and `apps/*/test` is a unit test.
Integration tests need a Chromium (Playwright's headless shell cache or `CHROMIUM_PATH`). The agent journeys in
`packages/agent-core/test/journeys.int.test.ts` are the fastest way to check agent/policy/report changes end to end.
Environment variables: `SQA_DATA_DIR` (separate data directory; e2e uses a temp dir), `SQA_ENABLE_MOCK` (creates and lists the deterministic mock provider; e2e sets it, users never see the mock), `SQA_E2E_NO_SHELL` (don't open
files with the OS), `SQA_E2E_KNOWLEDGE_FILE` (stands in for the file dialog), `SQA_E2E_ATTACH_FILES` (stands in for the composer's file dialog), `SQA_E2E_EXPORT_DIR` (stands in for the report save dialog), `SQA_E2E_FILE_ROOT` (stands in for the home folder `@` file search walks), `SQA_E2E_WORKSPACE_DIR` (stands in for the workspace folder dialog), `SQA_WORKSPACE_DIR` (default workspace instead of the home folder), `SQA_SEARCH_URL` (results page with `{q}` that `web_search` uses instead of DuckDuckGo; tests point it at the demo's `/search`), `SQA_LIVE_ANTHROPIC_KEY` /
`SQA_LIVE_MODEL` / `SQA_LIVE_ANTHROPIC_BASE_URL` (live journeys, including a QA-team one; the base URL selects an Anthropic-compatible gateway). Exported regression tests read `SQA_BASE_URL`, `SQA_CHROMIUM_PATH` and one
`SQA_SECRET_<REF>` per credential.

Releases: bump `apps/desktop/package.json` version, then push tag `v<version>`; `.github/workflows/release.yml` builds
macOS/Windows/Linux installers and attaches them to a GitHub Release (notes: `.github/release-notes.md`). No auto-update.

Packaging: the build flips Electron fuses (no run-as-node, no `--inspect`, asar-only), so Playwright can't drive the
packaged app — test it with `package:smoke`. Flipping fuses breaks Electron's signature, so macOS builds are ad-hoc
signed (`identity: "-"`); without a signature Apple Silicon kills the app at launch.

## Tooling decisions

- TypeScript 7 strict (`noUncheckedIndexedAccess`, `verbatimModuleSyntax` — use `import type`). TS 7 has no JS
  compiler API, so typescript-eslint cannot run; **Biome** is the linter/formatter. Don't add ESLint.
- `pnpm-workspace.yaml` pins exact versions and enforces a 3-day `minimumReleaseAge`; packages with install scripts must
  be listed under `allowBuilds`.
- SQLite is Node's built-in `node:sqlite` (Electron 45 ships Node 24 / SQLite 3.54), wrapped by Drizzle. No native
  SQLite addon, so nothing to rebuild for Electron's ABI. Drizzle 0.45 has no `node:sqlite` driver, so storage uses
  `drizzle-orm/sqlite-proxy` with a callback that runs statements on a `DatabaseSync`. Migrations are versioned; run events are an append-only log
  used for audit and crash recovery.
- Some newest releases fall inside the release-age window (e.g. Playwright 1.65.2 → pinned 1.65.0); pick the newest
  mature version rather than adding `minimumReleaseAgeExclude`.

## Architecture

### Browser: Electron-native CDP, not Playwright

The target site is rendered in a `WebContentsView` and driven through `webContents.debugger` (Chrome DevTools Protocol)
in the main process. The AI and the user share this one view, so user takeover (login, OTP, CAPTCHA) means switching
the controller, not switching browsers. Do not introduce Playwright into the runtime browser path, and do not enable
`--remote-debugging-port`. Playwright is used only for e2e tests of the desktop app and for exported regression tests.

Because Playwright is absent, `packages/browser-runtime` owns what it would have provided: actionability checks
(attached/visible/stable/enabled/receives events), auto-waiting, element-ID → node resolution across frames and shadow
DOM, and re-resolution after re-renders. Observations give the model stable element IDs; it never writes selectors.

Target views must stay untrusted: no preload, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, a
per-project session partition (`persist:project-<id>`; a non-persistent partition for incognito), and restrictive
navigation, popup, permission and download handlers. Only the app's own renderer gets a (narrow, validated) preload API.

### Package boundaries

`apps/desktop` is split into `main` (Electron main process: owns the agent, browser, storage), `preload` (narrow IPC
bridge; every payload Zod-validated, sender checked) and `renderer` (React UI). Logic lives in `packages/*`, not in the
app:

- `shared` — cross-package types/schemas, including the normalized model protocol (`AgentRequest`/`AgentResponse`).
- `agent-core` — explicit agent state machine and main loop, budgets, loop/duplicate detection, cancellation, recovery.
- `model-gateway` — `ModelProvider` adapters: one LangChain provider (`langchain.ts`: `ChatAnthropic` for
  `anthropic`, `ChatOpenAI` on Responses for `openai`, on Chat Completions for `openrouter` and `omniroute`) and the deterministic
  mock. There are no native SDK adapters. Adapters translate to/from the normalized protocol; the mock uses the same protocol, never a separate app path.
- `tool-registry` — registered tools with Zod input/output schemas, risk class, allowed environments, approval rule.
- `policy-engine` — environment classification (unknown ⇒ production) and allow / require-approval / deny decisions.
  A network-level guard that blocks unapproved mutating requests in production is planned as the core safety backstop.
- `test-domain` — campaign/suite/case model and status rules (PASS needs evidence, FAIL needs expected vs actual,
  BLOCKED needs a blocker, INCONCLUSIVE needs a `toolIssue` — the tool could not confirm the outcome, not a product
  failure — unrun dependents are NOT_TESTED, SKIPPED needs a policy/scope reason). Totals must reconcile.
  A dependency only orders work: a case whose own steps and assertions pass may PASS even if its dependency failed,
  with the dependency noted in its reason. BLOCKED `blockedBy` must name a dependency and is cited in the report.
  A FAIL whose actual says the product worked, or blames timing or the tool (`failContradiction`), is rejected.
- `browser-runtime`, `evidence-service`, `report-engine` (HTML/JSON/JUnit), `storage` (Drizzle schema + migrations),
  `fixture-manager`, `file-analysis`, `knowledge-service`.

Desktop specifics: `apps/desktop/src/main/electron-host.ts` implements `BrowserHost` (WebContentsView + debugger;
popups become tabs; navigation outside allowed hosts is blocked). `app-service.ts` owns storage, secrets and the single
active run; `ipc-handlers.ts` maps the channels in `src/shared/ipc.ts`. Channel names live in `src/shared/channels.ts`
so the sandboxed preload bundle stays dependency-free — add a channel in both places (a type check enforces it). The
renderer positions the native view by reporting the browser pane's rect (`browser:bounds`) and hides it under modals.
Agent cursor: `BrowserTab` reports each click / hover / type / scroll point (`PointerAction`, a session `pointer`
event), and `ElectronBrowserHost.showPointer` draws it in a transparent, sandboxed overlay view of the app's own
(`CURSOR_PAGE`, a data: URL) laid over the active page. The target page never sees it, and it hides while the user is in control.

The mock provider (`model-gateway/src/mock.ts`) replays the transcript into state each turn and must stay generic: it
reasons only from observations and the goal, never from demo-app specifics. Steps that should run once must check
their own result ids, because later observations can satisfy their preconditions again. History keeps only the last
few full observations (`OBSERVATION_RESULT_LIMIT`), trimmed in batches (`OBSERVATION_TRIM_AT`) because each trim edits
history; trimmed ones have only url/title. Keep provider history append-only (it is what makes the prompt cache hit):
each user/tool message freezes its run state in `context` when first sent, and `toLangChainMessages` renders that
frozen state, so each request starts with the previous one byte for byte. Live journeys:
`SQA_LIVE_ANTHROPIC_KEY=… [SQA_LIVE_MODEL=…] [SQA_LIVE_ANTHROPIC_BASE_URL=…] pnpm test:integration` (costs money; skipped
without the key). They print the run's event trail; add `--silent=false` to see it for passing tests.

API and database tools (`agent-core/src/tools/api.ts`) are `enabledByDefault: false`; the Settings UI for enabling
them was removed at the user's request, so they stay off unless `tools:set` / `dataSources:*` are called. `api_request` risk depends on the method (`apiRisk`), so the policy engine gates writes;
database tools run only the user's named SELECT queries on a read-only connection (SQLite only). Quality checks
(`tools/checks.ts`) inject axe-core only into the isolated world, never the page.

The mode is picked per message in the composer (`ModeMenu.tsx`, ⇧Tab cycles, remembered in localStorage) and sent as
`mode` on `runs:start` / `runs:continue`; `runs:mode` changes a running chat (`AgentRuntime.setActionMode`, effective
from the next action). `ActionMode` (in `shared`; `actionMode` on environments and runs): `autonomous` ("Auto", the
default) never asks for approval, `full` allows changes but asks before destructive ones, `ask` requires approval for
every change, upload and destructive action, `read_only` denies them; `auto` (environment-based: production-like ⇒
read-only audit) remains for older environments. An explicit mode lifts the production read-only scope. Modes never
loosen the domain allow-list or disabled tools. The network guard (`guardActive` in policy-engine) blocks non-GET
requests outside an approved action window, a sign-in window, or a user takeover: always for `read_only` and `ask`,
never for `full` / `autonomous`, and for `auto` only on production-like targets.

Projects are only a name (`ProjectDialog`). Chats and browsing need no project: they use the hidden built-in project `prj_default` ("No project"; `DEFAULT_PROJECT_ID` in storage, `NO_PROJECT_ID` in `src/shared/channels.ts`), created by `init`, left out of `projects:list` and never deletable. Deleting a project deletes its chats; `projects:remove` returns their ids so the renderer drops them. A single stopped chat is deleted from the sidebar (`runs:remove` → `AppService.deleteRun`; a running one must be stopped first). `runs:start` without `environmentId` resolves the target
(`AppService.resolveEnvironment`): the first http(s) URL in the message or its attached text files, else the page open
in the project's user browser, else the project's existing environment, else the start fails asking for an address.
Every host those texts name is allowed (`briefTarget` in policy-engine), and the kind is the most production-like of
them (`strictestKind`). The project keeps one environment, re-pointed for a new brief by merging its hosts (`repoint`;
never widened to `*`). Hosts the agent meets while browsing are never added automatically: opening one asks the user
(`allow_host` user input, in every mode); allowed, it joins the run's list (runtime and `ElectronBrowserHost` via
`onHostAllowed`), refused, the cases that need it are BLOCKED, not SKIPPED. Before planning, a fresh run opens each
named site once (`preflight`) and asks the user right away when one does not load. Sign-in details come
from the agent asking with kind `credentials` (`CredentialsForm.tsx` → `control:credentials`): they become run-only
secrets `username` / `password` in the runtime's redactor and `chatSecrets`, never stored.

The user's own browser (`main/user-browser.ts`, `browser:*` channels, `browser:update` events) shows in the pane when
no running chat is on screen: tabs, back/forward/reload and an address bar (`main/address.ts`: addresses get a scheme,
anything else becomes a Google search; only http(s) loads). Its views are untrusted like run views (sandbox, no
preload, permissions denied) in the project's partition, so a sign-in there carries over to runs; the agent never
drives them.

Every real provider goes through LangChain (the user asked for one approach). The UI never says "LangChain": provider
names are just Anthropic / OpenAI / OpenRouter / OmniRoute. Migration `0005_langchain_providers` maps the old `langchain_*` types
to the plain ones and strips "(LangChain)" from saved names. `LangChainProvider` binds the run's JSON schemas
as tools and never executes them. For Anthropic it puts cache breakpoints on the system prompt and the newest block,
and sends tool results as raw `tool_result` blocks, because ChatAnthropic drops a `ToolMessage`'s error status. It
deletes the LangSmith tracing variables (`TRACING_ENV`) from the process, so transcripts never go to LangSmith.
Base URLs are always passed explicitly, so `LANGSMITH_GATEWAY` can't reroute requests through LangSmith.

QA team (`agent-core/src/team.ts`): the composer's Agents menu (`AgentsMenu.tsx`; per chat like the model pick: `LiveRun.agents`, restored from `runs:chat` `agents`; new chats start with one agent, not remembered app-wide) sends
`agents: "single" | "team"` on `runs:start` / `runs:continue`; it is stored in `test_runs.agents` so resumes and
follow-ups keep it, and applies only to site testing (a general chat always uses one agent). A team run has three
members taking turns on one browser and plan: planner (explores, creates suites/cases), executor (runs cases, records
assertions), reviewer (records results, finishes). Every member is offered the same tools plus `agent_handoff` (a stable
cached prefix); the run state names the member and its tools (`context.agent`), and the runtime rejects a call to a tool
the member doesn't own (`ROLE_TOOLS`), naming the owner. `agent_handoff` is handled by the runtime, never the registry,
so it has no step or policy decision. After each turn a LangGraph `StateGraph` (`createTeamRouter`) picks the next
member: the handoff target, else the member keeps the turn, except an empty plan goes to the planner and an executor
with no open cases yields to the reviewer; a budget wrap-up goes to the reviewer. Turns are logged as `agent_turn`
events and assistant messages carry `agent`, from which a resume recovers the member (`roleFromHistory`). LangChain
only talks to the model and LangGraph only routes; neither executes tools. The mock acts as one member at a time
(`asMember`): it keeps the leading calls the member owns, or hands off to the owner of the first one it can't make.

Long runs: budgets (`DEFAULT_BUDGETS` in `guards.ts`) are generous. Input tokens count as billed (`billedInput`: a cache
read costs a tenth). When a limit (steps, turns, tokens, time) is hit, a run that recorded new results since its last
allowance gets a fresh one (`extendAllowance`, up to `maxExtensions`, a `budget_extended` event and forced
compaction), so a progressing run completes the full plan. Otherwise it starts a wrap-up (`wrapUpTurns` turns to record
results and finish) instead of a hard stop. To keep tokens low, an action's observation lists up to 100 elements
(`ACTION_ELEMENTS`), and the system prompt asks for batched calls and no re-inspect after an action. History over `compactAtChars` is compacted
(`compaction.ts`, checkpointed with `reset`); tool calls time out after `toolTimeoutMs`. The summary always carries a
coverage note, and a follow-up reopens cases that never ran (`TestPlan.reopenNeverRan`).

Checks and short-lived UI: text and element assertions poll for `waitMs` (default 3000, max 15000) before failing.
The page agent reports toasts and status/alert/live regions through an isolated-world-only binding as they appear
(`BrowserTab.transientMessages`); `message_appeared_since {text, since}` checks that log, so a message gone before the
check (or before a navigation) still counts.

Reports: HTML/JSON/JUnit are written at run end; PDF (HTML printed by a hidden sandboxed window, JS off), Word
(`docx`) and Markdown are rendered on demand by `reports:export` from the same `ReportModel` (`reportInput` →
`buildReportModel`). The readable formats (HTML, PDF, Word, Markdown) render `readableReport` (`report-engine/src/view.ts`):
a title for what was tested (`report_title` from `test_finish` / `control_complete`, else suites + site; never the
user's request), totals, then (when the brief listed ids, recorded as a `brief_checklist` event) an `ID / Check / Result
/ Notes` table with tests in brief order, "Problems found" (product FAILs only), Tool issues (INCONCLUSIVE), Blocked,
then each test's expected / what happened / status. When the brief asks for the report at a `.md` path, the run writes
the Markdown export there if it is inside the workspace (`insideWorkspace`), else says why not (`report_copy` event). They carry no model, tokens,
steps, ids, hashes, screenshots, local paths or the agent's chat summary (`readable()` strips those from agent text);
the JSON report keeps the full record. Keep the section lists of `render.ts`, `markdown.ts` and `docx.ts` in step. Settings offers only Anthropic, OpenAI, OpenRouter and OmniRoute (`PROVIDER_PRESETS`; OmniRoute is the OpenAI-compatible gateway, default `http://localhost:20128/v1`, models from its `/models`; the IPC's inline `PROVIDER_TYPES` is checked against the gateway's in `ipc-handlers.ts`); each saved provider has a required default model. The composer's model menu (`ModelMenu.tsx`) picks provider + model for the next run (`runs:start` `model` overrides the saved one for that run only). Model lists come from `model-gateway/src/models.ts`; Anthropic-type providers always offer the fixed Claude Code list (Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5) without asking the gateway, which lists every model it routes; when a provider can't list, `suggestedModels` gives real ids per provider.

Composer attachments (`Attachments.tsx`): the paperclip (`attachments:pick`, stubbed by `SQA_E2E_ATTACH_FILES`, paths
joined with the OS path delimiter) and paste/drop (`attachments:add`, base64) hand files to main, which reads them and
returns only tokens and previews; images (PNG/JPEG/GIF/WebP ≤ 5 MB) stay images, other files go through
`extractDocument` as text. Typing `@` lists the project's current knowledge documents; a mentioned one is sent as its
full text. Attachments ride on the first user message (`AgentMessage.attachments`), so resumed runs keep them; the
transcript checkpoint redacts text but leaves image bytes intact. Goals may be up to `MAX_GOAL_LENGTH` (100,000) characters;
the per-turn run state repeats only the first 2,000. Saved providers (`providers:remove`) and knowledge versions
(`knowledge:remove`; the version it superseded becomes current again) can be deleted.

Chats: AppService keeps several active runs (`MAX_ACTIVE_RUNS`), each with its own `ElectronBrowserHost`; `runs:show` picks
which one's view is on screen. The composer's send depends on the chat on screen: a new chat calls `runs:start`; a running
one gets `runs:message` (`AgentRuntime.sendUserMessage`: answers a pending user-input request, or queues the text for the
next model turn); an ended one gets `runs:continue`, which reopens the run like a resume (`loadRecoveryState`) with a
`followUp` message instead of a restart note and a fresh step budget. The prefixes of those messages
(`FOLLOW_UP_PREFIX`, `MID_RUN_PREFIX` in `model-gateway/src/prompt.ts`) are what the mock recognises. A one-time code
typed in chat while the agent waits for an OTP becomes a run-only secret `chat_code_N`, filled by `secretRef` and
added to the redactor; never put it in history. `runs:chat` rebuilds a chat from `run_started` / `run_continued` /
`user_message` / `assistant_message` events plus steps, so keep logging those. `@` searches files through
`files:search` (main walks the home folder and returns tokens) and `files:attach`. PDF export loads the print HTML from
a temp file: data: URLs over 2 MB fail.

General chat: a message that isn't about testing a site (`aboutTesting` in `AppService.resolveEnvironment`) runs
against the project's hidden "General chat" environment (`about:blank`, kind production, allowedDomains `["*"]`;
filtered out of `projects:environments`). A text-only model reply with no open cases ends the run as COMPLETED with the
text as summary and writes no report (no `report_generated`); the status line says "Working" instead of testing phases (`stateLabel` in `ui.tsx`) and a one-word message such as "Hi" is accepted (`goal` min 1); answers render through `Markdown.tsx` (React elements only, http(s) links open as browser tabs).
`agent-core/src/tools/web.ts`: `web_search` (DuckDuckGo HTML endpoint via POST, ads skipped) and `web_fetch` (GET,
no cookies, text only). `tools/system.ts`: `system_run_command` (risk `execute`: Auto runs it, Accept changes / Ask
first / `auto` ask, Read-only denies; the env loses `SQA_*`, `ELECTRON_*` and `*_KEY|_TOKEN|_SECRET|PASSWORD`; killed
as a process group on timeout or cancel) and `system_read_file` / `write_file` / `edit_file` / `list_files` /
`search_files`, whose paths must stay inside the workspace (realpath checked). System tools are offered only when the
run has a workspace: the project's `workspaceDir` (`WorkspaceMenu.tsx`, `projects:pickWorkspace`), else the home folder.

Voice dictation (`VoiceDictation.tsx`): the composer's mic records with MediaRecorder, `voice:transcribe` sends the
recording to a saved OpenAI-style provider (`model-gateway/src/transcribe.ts`: OpenAI multipart, OpenRouter base64
JSON, model `gpt-transcribe`), and the text is appended to the message for the user to send. Audio is never stored.
Anthropic providers can't transcribe; the mock answers a fixed sentence. Only the app window's session grants `media`
(audio only, `main/index.ts`); target and user-browser sessions deny every permission. e2e uses Chromium's fake
microphone switches.

Native windows: the agent can't drive OS dialogs, so `browser-runtime/src/tab.ts` replaces `window.print` in every
frame (main world, via `Runtime.addBinding` + `addScriptToEvaluateOnNewDocument`) and records a `print` dialog
("suppressed") in the observation; alert/confirm/prompt are closed automatically (confirm/prompt dismissed). Sessions
emit a `dialog` event. Finishing early: `test_finish` / `control_complete` refuse (`finishPushback`) while cases have
no result or items the brief lists have no case, as long as no budget limit was hit; they refuse again only after
progress (a new case or result), so a stuck agent still finishes. The brief is the task list in the goal or its text
files (`extractChecklist` in test-domain: `- [ ] **H1. …**` items, else id-led list lines); the run state shows the
items without a case, a text-only reply doesn't end the run while some remain, and at run end they become NOT_TESTED
cases so the report covers the whole brief.

Attention: `main/attention.ts` turns approvals, user-input requests, page dialogs and run ends (not cancels) into
Electron system notifications, sent only when the app window isn't focused (`AppService.notify`, listed in
`diagnostics:get` as `notices`). Clicking one focuses the window and sends `app:focusChat` so the renderer opens that
chat. The browser pane is hidden by default (`browserOpen` in the store, remembered in localStorage, title-bar button
and ⇧⌘B); it opens by itself when the chat on screen first navigates to an http(s) page or hands the user control, so
general chats never show it. When it unmounts it reports `browser:bounds` with `visible: false` to hide the native view.

Screenshots: off by default (`ScreenshotToggle.tsx` in the composer, localStorage `sqa.screenshots`, sent as
`screenshots` on `runs:start` / `runs:continue`, stored in `test_runs.screenshots`). Off, `evidence_capture` and
`browser_screenshot` record a `page_state` evidence item (url, title, headings, visible text) instead of an image, so
PASS still has evidence, and `check_visual` is not offered.

Model picks are per chat: `LiveRun.selection` holds the chat's provider + model (restored from `runs:chat`
`selection`, which reads the run's `providerConfigId` / `providerLabel`; a continued run updates both). The store's
`selection` is only the pick for the next new chat and resets to the default provider's saved model once it starts.

The agent cursor waits for itself: `BrowserTab.point` awaits the host's `showPointer` (bounded by `POINTER_WAIT_MS`)
before dispatching input, so the click lands under the cursor; `CURSOR_PAGE`'s `move` glides 120–380 ms by distance,
resolves on arrival, clamps to the pane, fades after idle, and honours reduced motion.

Secrets (API keys, passwords, OTP codes) never enter SQLite, logs, evidence, reports or model context; they go through a
credential-store abstraction backed by Electron `safeStorage` (`keytar` is archived — don't use it), with env-var
fallback in development.

## Repo rules

- Don't create a git remote, push, or commit unless the user asks.
- Never point development tests at a real production site; use `apps/demo-target`.
- Don't report a feature as working without having run a test that exercises it; distinguish implemented, partial,
  mocked, untested and blocked work.
