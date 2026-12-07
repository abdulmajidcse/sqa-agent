## Install

| System                | File                                               |
| --------------------- | -------------------------------------------------- |
| macOS (Apple Silicon) | `SQA Agent-<version>-arm64.dmg`                    |
| Windows               | `SQA Agent Setup <version>.exe`                    |
| Linux                 | `.AppImage` (any distro) or `.deb` (Debian/Ubuntu) |

These builds are not signed with a paid certificate, so the first launch shows a warning:

- **macOS:** "SQA Agent can't be opened". Right-click the app → **Open**, or System Settings → Privacy & Security → **Open Anyway**.
- **Windows:** "Windows protected your PC". Click **More info** → **Run anyway**.
- **Linux:** make the AppImage executable (`chmod +x`) and run it.

The app doesn't update itself: download the newest release and install it over the old one. Your projects, chats and saved providers are kept.
