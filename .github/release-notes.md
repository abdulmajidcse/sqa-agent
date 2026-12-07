## What's new in 0.2.2

- **Every site your brief names is allowed**, from the message or attached files. Each one is opened once before
  planning. When the agent meets another site, you are asked whether to allow it for this run; if you refuse, those
  tests are marked Blocked instead of Skipped.
- **Short-lived messages are caught**: checks wait a few seconds before failing, and toasts that have already gone
  still count.
- **New Inconclusive result** for checks the tool could not confirm, kept apart from real product failures.
- **Reports follow your brief's ids** with an ID / Check / Result / Notes table, separate Problems found, Tool issues
  and Blocked sections, and blocked dependencies cited. When the brief names a `.md` path in your workspace, the
  report is saved there too.
- OmniRoute now defaults to the `auto` model.

## What's new in 0.2.1

- **One agent / QA team is chosen per chat**, like the model: a pick in a chat changes only that chat, and new chats
  start with one agent.

## What's new in 0.2.0

- **Delete chats** from the sidebar (hover a chat, click the trash icon).
- **Everyday questions stay simple**: a chat that isn't about testing a site gets a plain answer, with no test report,
  and a short first message like "Hi" can be sent.
- **Screenshots are optional and off by default**, which makes long test runs much faster. Turn them on with the
  **Screenshots** button in the composer; without them, evidence is a text record of each page.
- **Model choice per chat**: picking a model in a chat changes only that chat; new chats start from your default model.
- **Smoother agent cursor**: each click or keystroke happens after the cursor arrives, so it lands where you see it.
- Clearer error messages from gateways such as OmniRoute.

## Install

| System                | File                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| macOS (Apple Silicon) | `SQA.Agent-<version>-arm64.dmg` (or the `.zip`)                                                |
| Windows (64-bit)      | `SQA.Agent.Setup.<version>.exe`                                                                |
| Linux (64-bit)        | `SQA.Agent-<version>.AppImage` (any distro) or `sqa-agent_<version>_amd64.deb` (Debian/Ubuntu) |

These builds are not signed with a paid certificate, so the first launch shows a warning.

### macOS: "SQA Agent" Not Opened

macOS says Apple could not verify the app. Click **Done** (not Move to Trash), drag the app to Applications, then
run this in Terminal:

```sh
xattr -dr com.apple.quarantine "/Applications/SQA Agent.app"
```

Alternatively, **System Settings → Privacy & Security** may show an **Open Anyway** button for SQA Agent; macOS doesn't
always offer it for unsigned apps, so use the command above if it's missing.

You only need to do this once.

### Windows

"Windows protected your PC": click **More info** → **Run anyway**.

### Linux

Make the AppImage executable (`chmod +x SQA.Agent-*.AppImage`) and run it, or install the `.deb` with
`sudo apt install ./sqa-agent_*_amd64.deb`.

## Updating

The app doesn't update itself: download the newest release and install it over the old one. Your projects, chats and
saved providers are kept.
