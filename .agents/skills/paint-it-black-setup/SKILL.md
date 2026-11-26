---
name: paint-it-black-setup
description: Install, upgrade, or troubleshoot Paint It Black's Chrome extension and local companion on macOS, Linux, or Windows with WSL2. Use for first-run setup, connection errors, or missing local AI backends.
---

# Set up Paint It Black

Run commands from the [Paint It Black checkout](https://github.com/GearlessJoeL/paint-it-black) on the machine running Chrome. On Windows, use the user's WSL2 distro with Windows interop enabled. Run as the desktop user so startup and Chrome Native Messaging are registered for the right account.

## Install or upgrade

```bash
bash scripts/setup.sh
```

The [installer](../../../scripts/setup.sh) reuses or prepares Node and LaTeX, validates a local compile, copies the companion to a stable per-user directory, and registers background startup. Keep the existing app data directory on upgrades so configured resumes and archives stay available. Setup can restart the companion, so wait for any active import or generation to finish before rerunning it.

To provision the runtime and companion files without registering or starting the service, run:

```bash
bash scripts/setup.sh --prepare-only
```

## Finish in Chrome

1. In `chrome://extensions`, enable **Developer mode** and choose **Load unpacked**. Use the `extension` directory printed by setup, normally `~/.local/share/paint-it-black/companion/extension`. For an extension already loaded from that directory, click **Reload** after an upgrade.

   On Windows, substitute the printed WSL path and use the result in Windows Chrome.

   ```bash
   wslpath -w '/path/printed/by/setup/extension'
   ```

2. In the **Setup & Settings** page (also reachable later from the side panel via **Settings → Set up & Advanced settings**), choose the user's backend and click **Test connection** to verify it. The user signs in to their chosen CLI or enters their API key directly in Chrome. An existing local model endpoint can also be used. The installer does not configure provider credentials.
3. Optionally choose a custom **Resume archive folder** (via **Browse…** or a local path) before importing. If no resume is configured, have the user select their own text-based PDF or self-contained LaTeX file. PDF conversion sends extracted text to the selected backend. LaTeX import compiles locally without AI conversion. Review the one-page import in Chrome. The bundled sample is fictional and is only used for setup preflight unless the user explicitly selects it.

## Verify and troubleshoot

Use the companion URL configured in Chrome. These requests inspect local status without generating a resume or sending credentials.

```bash
curl -fsS --max-time 5 http://127.0.0.1:8787/api/ping
curl -fsS --max-time 45 http://127.0.0.1:8787/api/health
curl -fsS --max-time 5 http://127.0.0.1:8787/api/setup/status
```

- **Ping fails.** On macOS, check the service and `~/Library/Logs/resume-tailor/server.log`.

  ```bash
  launchctl print "gui/$(id -u)/com.local.resume_tailor.server"
  ```

  On Linux or WSL with a user systemd session, check the user service.

  ```bash
  systemctl --user status resume-tailor.service
  ```

  WSL without a user systemd session uses Windows Startup and a keepalive launcher with logs at `~/.local/state/resume-tailor/server.log`. If the port is occupied, identify the listener before stopping or replacing any process.
- **Ping works but Chrome is offline.** Check the companion URL and click **Reconnect**. Verify Chrome was loaded from the installed extension path. If Native Messaging registration failed, use the [installer's platform-specific registrations](../../../scripts/install-autostart.sh) to diagnose the issue. A successful ping confirms a listener, while startup registration is verified separately.
- **LaTeX or an AI backend is missing.** Check `latex.installed` and the selected backend in `/api/health`. Use installer output for missing TeX. After installing or signing in to a CLI on the companion's OS, click **Reconnect** to refresh its availability and models. For API backends using a key stored in Chrome, verify readiness in the side panel because the health endpoint cannot see that key.
- **Resume still required.** `/api/setup/status` reports `resumeConfigured`, `resumeRepoDir`, `resumeArchiveRoot`, and `defaultArchiveRoot`. If `resumeConfigured` is false on a new install, finish the user-selected import. Note that pointing **Resume archive folder** at an empty directory also sets `resumeConfigured` to false until a resume is imported or a folder containing master resumes is selected. If an existing resume disappeared, check its configured location before importing a replacement. Keep the original resume and local archive intact.

Report separately whether the companion responds, background startup is registered, and Chrome is ready to generate. Summarize errors without including credentials or private resume content.
