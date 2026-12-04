# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

SQA Agent Desktop: an Electron desktop app in which an AI agent explores a target web app, plans and runs tests in an
embedded browser, and produces evidence-backed reports. The model decides what to do; the app is the controlled runtime
that validates, permits, executes and records every action. The model never runs generated code, shell commands,
arbitrary JavaScript, SQL or filesystem access — only registered tools with Zod-validated arguments.

Status: see `docs/ROADMAP.md` for implemented / partial / mocked / blocked work — keep it current. Every journey runs
end to end with the deterministic mock provider; the two live journeys have also passed through an Anthropic-compatible
gateway (OmniRoute), but not yet against the first-party API. Keep the repo runnable (`pnpm verify` green) after every change.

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
files with the OS), `SQA_E2E_KNOWLEDGE_FILE` (stands in for the file dialog), `SQA_E2E_ATTACH_FILES` (stands in for the composer's file dialog), `SQA_E2E_EXPORT_DIR` (stands in for the report save dialog), `SQA_LIVE_ANTHROPIC_KEY` /
`SQA_LIVE_MODEL` / `SQA_LIVE_ANTHROPIC_BASE_URL` (live journeys; the base URL selects an Anthropic-compatible gateway). Exported regression tests read `SQA_BASE_URL`, `SQA_CHROMIUM_PATH` and one
`SQA_SECRET_<REF>` per credential.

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
- `model-gateway` — `ModelProvider` adapters (Anthropic, OpenAI Responses, OpenAI-/Anthropic-compatible, deterministic
  mock). Adapters translate to/from the normalized protocol; the mock uses the same protocol, never a separate app path.
- `tool-registry` — registered tools with Zod input/output schemas, risk class, allowed environments, approval rule.
- `policy-engine` — environment classification (unknown ⇒ production) and allow / require-approval / deny decisions.
  A network-level guard that blocks unapproved mutating requests in production is planned as the core safety backstop.
- `test-domain` — campaign/suite/case model and status rules (PASS needs evidence, FAIL needs expected vs actual,
  BLOCKED needs a blocker, unrun dependents are NOT_TESTED, SKIPPED needs a policy/scope reason). Totals must reconcile.
- `browser-runtime`, `evidence-service`, `report-engine` (HTML/JSON/JUnit), `storage` (Drizzle schema + migrations),
  `fixture-manager`, `file-analysis`, `knowledge-service`.

Desktop specifics: `apps/desktop/src/main/electron-host.ts` implements `BrowserHost` (WebContentsView + debugger;
popups become tabs; navigation outside allowed hosts is blocked). `app-service.ts` owns storage, secrets and the single
active run; `ipc-handlers.ts` maps the channels in `src/shared/ipc.ts`. Channel names live in `src/shared/channels.ts`
so the sandboxed preload bundle stays dependency-free — add a channel in both places (a type check enforces it). The
renderer positions the native view by reporting the browser pane's rect (`browser:bounds`) and hides it under modals.

The mock provider (`model-gateway/src/mock.ts`) replays the transcript into state each turn and must stay generic: it
reasons only from observations and the goal, never from demo-app specifics. Steps that should run once must check
their own result ids, because later observations can satisfy their preconditions again. History keeps only the last
few full observations (`OBSERVATION_RESULT_LIMIT`), trimmed in batches (`OBSERVATION_TRIM_AT`) because each trim edits
history; trimmed ones have only url/title. Keep provider history append-only: each user/tool message freezes its run
state in `context` when first sent, and Anthropic assistant turns replay their original blocks (`replay`). Live journeys:
`SQA_LIVE_ANTHROPIC_KEY=… [SQA_LIVE_MODEL=…] [SQA_LIVE_ANTHROPIC_BASE_URL=…] pnpm test:integration` (costs money; skipped
without the key). They print the run's event trail; add `--silent=false` to see it for passing tests. Gateway streams are
parsed by `accumulateInOrder` (`model-gateway/src/anthropic.ts`) because some gateways reuse one block index.

API and database tools (`agent-core/src/tools/api.ts`) are `enabledByDefault: false` and enabled per project in
Settings → Project tools. `api_request` risk depends on the method (`apiRisk`), so the policy engine gates writes;
database tools run only the user's named SELECT queries on a read-only connection (SQLite only). Quality checks
(`tools/checks.ts`) inject axe-core only into the isolated world, never the page.

Each environment has a user-chosen action mode (`ActionMode` in `shared`; `actionMode` on environments and runs):
`auto` keeps the environment-based policy (production-like ⇒ read-only audit), `read_only` denies changes, uploads and
destructive actions, `ask` requires approval for all of them, `full` allows changes but still asks before destructive
ones. Modes never loosen the domain allow-list or disabled tools. The network guard (`guardActive` in policy-engine)
blocks non-GET requests outside an approved action window, a sign-in window, or a user takeover: always for `read_only`
and `ask`, never for `full`, and for `auto` only on production-like targets.

Reports: HTML/JSON/JUnit are written at run end; PDF (HTML printed by a hidden sandboxed window, JS off, screenshots
inlined after a path check), Word (`docx`) and Markdown are rendered on demand by `reports:export` from the same
`ReportModel` (`reportInput` → `buildReportModel`). Keep the section lists of `render.ts`, `markdown.ts` and `docx.ts`
in step. Settings offers only Anthropic, OpenAI and OpenRouter (`PROVIDER_PRESETS`); each saved provider has a required default model. The composer's model menu (`ModelMenu.tsx`) picks provider + model for the next run (`runs:start` `model` overrides the saved one for that run only). Model lists come from `model-gateway/src/models.ts`; Anthropic-type providers always offer the fixed Claude Code list (Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5) without asking the gateway, which lists every model it routes; when a provider can't list, `suggestedModels` gives real ids per provider.

Composer attachments (`Attachments.tsx`): the paperclip (`attachments:pick`, stubbed by `SQA_E2E_ATTACH_FILES`, paths
joined with the OS path delimiter) and paste/drop (`attachments:add`, base64) hand files to main, which reads them and
returns only tokens and previews; images (PNG/JPEG/GIF/WebP ≤ 5 MB) stay images, other files go through
`extractDocument` as text. Typing `@` lists the project's current knowledge documents; a mentioned one is sent as its
full text. Attachments ride on the first user message (`AgentMessage.attachments`), so resumed runs keep them; the
transcript checkpoint redacts text but leaves image bytes intact. Goals may be up to `MAX_GOAL_LENGTH` (100,000) characters;
the per-turn run state repeats only the first 2,000. Saved providers (`providers:remove`) and knowledge versions
(`knowledge:remove`; the version it superseded becomes current again) can be deleted.

Secrets (API keys, passwords, OTP codes) never enter SQLite, logs, evidence, reports or model context; they go through a
credential-store abstraction backed by Electron `safeStorage` (`keytar` is archived — don't use it), with env-var
fallback in development.

## Repo rules

- Don't create a git remote, push, or commit unless the user asks.
- Never point development tests at a real production site; use `apps/demo-target`.
- Don't report a feature as working without having run a test that exercises it; distinguish implemented, partial,
  mocked, untested and blocked work.
