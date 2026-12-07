## Install

| System | File |
| --- | --- |
| macOS (Apple Silicon) | `SQA.Agent-<version>-arm64.dmg` (or the `.zip`) |
| Windows (64-bit) | `SQA.Agent.Setup.<version>.exe` |
| Linux (64-bit) | `SQA.Agent-<version>.AppImage` (any distro) or `sqa-agent_<version>_amd64.deb` (Debian/Ubuntu) |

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
