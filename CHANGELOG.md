# Changelog

Notable changes to Paint It Black, with the date, contributor, and pull request or commit.

Add user-facing changes under **Unreleased**, newest first. Use the
`YYYY-MM-DD` date in America/Toronto, credit the contributor, and link to the
pull request or commit. Use the issue link while a pull request is pending.
Move the relevant entries under a dated version heading when a release is tagged.

## Unreleased

- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Added natural-language chat edits for rewriting summaries and bullets, appending bullets, and adding skills. Each edit is checked against the resume, facts the user shared in that job's chat, or confirmed experiences. The sidebar shows what changed, asks for clarification when needed, and lets users explicitly save eligible facts for reuse. [af0ce63](https://github.com/GearlessJoeL/paint-it-black/commit/af0ce6323fca7049ead86f94128fc4ba15d292cb)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Accepted personal experience stated within a Highlights or Summary edit request, with validation for common spellings of durations and acronyms. [238e911](https://github.com/GearlessJoeL/paint-it-black/commit/238e9118421a409404c61c2d2c6d4bd96a2edf41)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Restored each job posting’s conversation, unsent text, and selected revision when returning to it in Chrome. A running resume request can finish before the sidebar switches jobs. [ebf9a7d](https://github.com/GearlessJoeL/paint-it-black/commit/ebf9a7dd73634ae947ccb5a206dddda871a89c13)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Used facts supplied in chat to update existing Highlights and Summary fields, and showed edit guidance when validation rejects a proposed change. [72bfebf](https://github.com/GearlessJoeL/paint-it-black/commit/72bfebffd5a6b1b37000aa6af12dc3af52ee636e)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Fixed Antigravity CLI connection testing on current releases, allowed more time for its highest reasoning levels, and added troubleshooting instructions for common backend and companion failures. [bf70410](https://github.com/GearlessJoeL/paint-it-black/commit/bf70410df98c4aa409f8e50e604fd0c62ff0df69) · [dd41814](https://github.com/GearlessJoeL/paint-it-black/commit/dd4181427e6b4e29cd8dbb6056daee6caa730868)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Opened retrieved resumes and selected historical versions in the side-panel editor. PDF-only archives open read-only, and saving a PDF is a separate action. [f326a9b](https://github.com/GearlessJoeL/paint-it-black/commit/f326a9b1cf4c37f1acfc1eca32fd4d16c16c9cd5)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Centered the Resumes heading, refined search, and grouped tailored resumes by company and position with Quick View, Retrieve, and Delete. [1229cfd](https://github.com/GearlessJoeL/paint-it-black/commit/1229cfd6b0e360e27beb11512c2e509bcb9d31e5)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Replaced resume Trash with confirmed permanent deletion and added restart guidance when the running companion predates Resumes. [3ff4158](https://github.com/GearlessJoeL/paint-it-black/commit/3ff41585a7b846a0b12b296b3a72bfda61c16463)
- **2026-11-24 · Joel H (@GearlessJoeL), with Codex** — Added a searchable side-panel library for imported and tailored resumes, with inline preview, versioned exports, and recoverable local Trash. [5ae3585](https://github.com/GearlessJoeL/paint-it-black/commit/5ae3585945b41cf279c79e0c909c586ab6a27f15)
- **2026-11-23 · Joel H (@GearlessJoeL), with Codex** — Extended privacy protection to multilingual reference sections and PDF repair diagnostics, improved editing for common LaTeX templates, and checked new metrics and job terms against resume text and explicit user evidence. [PR #9](https://github.com/GearlessJoeL/paint-it-black/pull/9)
- **2026-11-23 · Joel H (@GearlessJoeL), with Codex** — Minimized contact details in tailoring requests, applied validated edits to the local LaTeX, and preserved the previous draft when the result could not be used. [PR #9](https://github.com/GearlessJoeL/paint-it-black/pull/9)
- **2026-11-23 · Joel H (@GearlessJoeL), with Codex** — Split side-panel and advanced settings, added live model discovery and backend connection testing, and moved Local URL setup into the side panel. [PR #8](https://github.com/GearlessJoeL/paint-it-black/pull/8)
- **2026-11-22 · Joel H (@GearlessJoeL)** — Fixed setup through symlinked paths on macOS and TinyTeX provisioning on minimal Linux. [PR #7](https://github.com/GearlessJoeL/paint-it-black/pull/7)
- **2026-11-22 · Kevin Yao (@KY-028)** — Added feedback on where candidates can substantiate impact, improved commented-out bullet handling, and expanded TeX font and mirror support. [PR #3](https://github.com/GearlessJoeL/paint-it-black/pull/3)
- **2026-11-22 · Joel H (@GearlessJoeL)** — Shortened the README and added a setup skill for AI agents. [PR #2](https://github.com/GearlessJoeL/paint-it-black/pull/2)
- **2026-11-21 · Joel H** — Switched the extension icon to black and ivory. [29a5554](https://github.com/GearlessJoeL/paint-it-black/commit/29a555431366f8e12be447ebbff4e78ed57508cf)
- **2026-11-21 · Joel H** — Added checks to preserve existing resume details during model edits and LaTeX repair. [009cc71](https://github.com/GearlessJoeL/paint-it-black/commit/009cc7179c0b04ad96cc17ea82dca5642f039d1e)
- **2026-11-20 · Joel H** — Automated first-run dependency setup and added PDF and LaTeX resume imports. [8fc9d53](https://github.com/GearlessJoeL/paint-it-black/commit/8fc9d53a5e15a744fe8d9119014261218d6a3e51)
- **2026-11-20 · Joel H** — Fixed background companion startup and enabled live model discovery for supported CLI backends. [02a1285](https://github.com/GearlessJoeL/paint-it-black/commit/02a1285bc2b97d72eb8e2c05360bf0d759c403e7)
