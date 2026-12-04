# SQA Agent Desktop

A desktop app in which an AI agent explores a web application in an embedded browser, plans and runs tests, asks before risky actions, hands control to you for things like one-time codes, and writes evidence-backed HTML/JSON/JUnit reports (downloadable as PDF, Word or Markdown). Passed cases can be exported as a Playwright regression test.

The model only chooses among registered tools whose arguments are validated with Zod. The app checks each call against policy, executes it, and records the result. The model never runs code, shell commands, SQL or arbitrary JavaScript.

See [docs/ROADMAP.md](docs/ROADMAP.md) for what is implemented, partial and untested.

## Requirements

- macOS, Windows or Linux with a desktop session
- Node ≥ 24 and pnpm 12
- For the runtime integration tests only: a Chromium. Run `npx playwright install chromium-headless-shell` or set `CHROMIUM_PATH`.

## Setup

```sh
pnpm install
pnpm verify        # lint, typecheck, unit, integration, e2e
```

## Try it

```sh
pnpm demo          # demo target on http://127.0.0.1:4010
pnpm dev           # desktop app
```

1. Click **New**. Only a name is required; the target URL and test account can be added later with the project's edit button. For the demo use target URL `http://127.0.0.1:4010/`, environment `local`, username `qa.user@example.test`, password `Correct-Horse-9`. The credentials go to the OS-encrypted store; the database keeps only their reference names. **What may the agent do?** picks the action mode: Automatic (by environment: production is read-only), Read-only, Ask first, or Full access (deletions still ask).
2. Keep the goal "Test the complete login flow and give me a report." and click **Start run**. The default provider is the offline deterministic mock.
3. When the agent asks for the verification code, the terminal running `pnpm demo` prints it on an `[outbox]` line. Type it into the browser pane, submit, then click **Return control**.
4. When the run completes, open the report from the **Report** menu, or download it as PDF, Word or Markdown.

To use a real model, open **Settings** and add Anthropic, OpenAI or a compatible gateway from the presets. The model field lists the provider's models; type a name if yours isn't listed. API keys are stored with OS encryption.

Each project can also hold reference documents (sidebar → **Project knowledge**); the agent cites only approved
versions. API and read-only SQLite query tools are off by default; enable them under **Settings → Project tools**.

If the app quits during a run, it offers to resume the run or close it as not tested the next time it opens.

## Package

```sh
pnpm --filter @sqa/desktop package:dir    # app in apps/desktop/dist
pnpm --filter @sqa/desktop package:smoke  # check the packaged app starts
```

Builds are not signed with a developer certificate (macOS gets an ad-hoc signature), so other machines will warn
before opening them.

## Layout

- `apps/desktop`: the Electron main process (agent, browser host, storage, IPC), the preload bridge, and the React renderer.
- `apps/demo-target`: a dependency-free test application with controlled defects.
- `packages/*`: the logic, including the agent core, the CDP browser runtime, the policy engine, the test domain, the model gateway, storage, evidence, reports, fixtures, file analysis and knowledge.

More detail for contributors is in [CLAUDE.md](CLAUDE.md).
