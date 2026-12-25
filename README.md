<div align="center">

<img src="extension/icons/icon-128.png" alt="Paint It Black icon" width="68" height="68" />

# Paint It Black

<p><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**Tailor your LaTeX resume to any job posting right inside Chrome — using your own AI, with your files staying local.**

Open a job posting, click **Generate Resume**, review edits in chat, choose a template, and save a one-page PDF.

<p>
  <a href="https://www.youtube.com/watch?v=KjYwS-nflNw"><img alt="Watch Demo on YouTube" src="https://img.shields.io/badge/YouTube-Watch%20Demo-FF0000?style=flat-square&logo=youtube&logoColor=white" /></a>
  <img alt="Chrome Extension" src="https://img.shields.io/badge/Chrome-Extension-111111?style=flat-square&logo=googlechrome&logoColor=white" />
  <img alt="Platforms" src="https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20WSL2-333333?style=flat-square" />
  <img alt="Bring Your Own AI" src="https://img.shields.io/badge/AI-CLI%20%7C%20API%20%7C%20Ollama-111111?style=flat-square" />
  <img alt="Local LaTeX" src="https://img.shields.io/badge/PDF-Local%20pdfLaTeX-333333?style=flat-square" />
</p>

[Demo](#demo) · [Highlights](#highlights) · [Templates](#9-instant-resume-templates) · [Quick Start](#quick-start) · [Daily Workflow](#daily-workflow) · [Privacy](#privacy-by-design) · [Architecture](#architecture)

</div>

---

## Demo

[![Watch the Paint It Black demo on YouTube](https://img.youtube.com/vi/KjYwS-nflNw/maxresdefault.jpg)](https://www.youtube.com/watch?v=KjYwS-nflNw)

<p align="center">
  <a href="https://www.youtube.com/watch?v=KjYwS-nflNw"><strong>▶ Watch the full demo on YouTube</strong></a>
</p>

### Quick workflow preview

![Jane Doe uses Paint It Black in Chrome to tailor her resume for Northline’s Backend Engineer role, approve an edit, and save a PDF.](docs/screenshots/sidepanel-workflow.gif)

Jane’s draft shows she cut API latency from **240 ms to 90 ms**. Northline also asks how she found the bottleneck. Jane adds what her traces revealed and reviews the edit before applying it.

*The applicant and job are fictional. AI and Companion responses are simulated.*

<details>
<summary><strong>See Jane’s one-page resume for Northline</strong></summary>

![Jane Doe’s resume in the Harvard template. The first bullet explains how she traced repeated PostgreSQL reads and cached shipment lookups in Redis.](docs/screenshots/resume-preview.png)

</details>

## Why "Paint It Black"?

> *"I see a red door and I want it painted black / No colors anymore, I want them to turn black."* — The Rolling Stones

Every job posting felt like another round of rewriting the same LaTeX bullets to get past ATS filters and stand out. I already had AI agents and API keys, so I dropped Simplify and built Paint It Black to use them right in Chrome.

**No extra SaaS subscription. Open a job tab, click Generate, and ship.**

---

## Highlights

| | |
| :--- | :--- |
| **Bring Your Own AI** | Works with **Codex CLI**, **Claude Code CLI**, **Antigravity CLI**, direct API keys (**OpenAI, Anthropic, Gemini, OpenRouter**), or verified **on-device Ollama**. |
| **Truth-First Chat Edits** | Rewrite summaries or bullets, add/delete/reorder bullets, update skills, or apply `**bold**` formatting — with inline review cards before anything touches your saved draft. |
| **9 Reversible Templates** | Switch between 9 RenderCV designs right from the **Resume Preview → Templates** gallery (or during import), and switch back to **Original layout** anytime without losing edits. |
| **Local-First Privacy** | Resumes, revisions, and pdfLaTeX builds stay on your machine. Contact headers stay local, recognized contact details are masked before AI calls, and site capture is opt-in. |
| **Built-In PDF & TeX Studio** | Native PDF preview with explicit page targets, ATS-safe word boundaries, side-by-side LaTeX editor with linting/autocomplete, and recoverable version history. |
| **Smart Archive & Experience Library** | Browse tailored resumes by company & role, jump back to the original **Job Post**, manage reusable facts & draft sections, and upgrade your master resume without losing past drafts. |

---

## 9 Instant Resume Templates

Click **Templates** in the Resume Preview toolbar (or pick one when importing a resume in Setup) to preview any style locally with your current edits — **no AI call or RenderCV account required**.

| | | |
| :---: | :---: | :---: |
| ![Classic](extension/shared/template-previews/classic.png)<br>**Classic**<br><sub>Blue headings with fine rules</sub> | ![Engineering Classic](extension/shared/template-previews/engineeringclassic.png)<br>**Engineering Classic**<br><sub>Left-aligned name & blue rules</sub> | ![Engineering Résumés](extension/shared/template-previews/engineeringresumes.png)<br>**Engineering Résumés**<br><sub>Compact serif & crisp black rules</sub> |
| ![Harvard](extension/shared/template-previews/harvard.png)<br>**Harvard**<br><sub>Centered headings between rules</sub> | ![ModernCV](extension/shared/template-previews/moderncv.png)<br>**ModernCV**<br><sub>Accent bars & left-aligned name</sub> | ![Sb2nov](extension/shared/template-previews/sb2nov.png)<br>**Sb2nov**<br><sub>Traditional serif & open bullets</sub> |
| ![Ink](extension/shared/template-previews/ink.png)<br>**Ink**<br><sub>Plum small caps & left name</sub> | ![Opal](extension/shared/template-previews/opal.png)<br>**Opal**<br><sub>Centered teal headings</sub> | ![Ember](extension/shared/template-previews/ember.png)<br>**Ember**<br><sub>Brick red headings & diamonds</sub> |

- Pick any thumbnail to render a live preview immediately; click **Apply** to save a new revision or **Discard** to revert.
- Choose **Original layout** at any time to restore your draft's own LaTeX formatting while keeping all your wording edits.

<details>
<summary><strong>Template & PDF rendering details</strong></summary>

- The nine designs adapt [RenderCV](https://github.com/rendercv/rendercv)'s Classic, Engineering Classic, Engineering Résumés, Harvard, ModernCV, Sb2nov, Ink, Opal, and Ember themes for local `pdfLaTeX`. They style standard section titles, bullets, and centered name blocks while keeping your document body, margins, and entry commands intact.
- A template-only switch preserves any already-published Experience Library bullet in that revision, and the TeX editor protects handwritten edits inside the generated template block.
- Newly rendered PDFs write explicit word spaces, disable basic Latin letter-pair kerning/ligatures, and keep hyphenated keywords together so ATS and PDF readers extract clean word boundaries. Check the preview before applying if line breaks shift; compiling `.tex` outside the Companion uses your own compiler settings.
- The [design settings](extension/shared/rendercv-designs.js) are bundled under the [RenderCV MIT license](extension/shared/RenderCV-LICENSE.txt). To refresh them from the [pinned upstream commit](https://github.com/rendercv/rendercv/tree/d7414127c931a3b6095017bcf95e44d0e61798bd), run `node scripts/import-rendercv-themes.mjs /path/to/rendercv`.
- To run the optional PDF extraction regression with both PDF.js and `pypdf`, set `PAINT_PYPDF_PYTHON` to a Python binary with `pypdf` installed and run:
  ```bash
  PAINT_REQUIRE_NATIVE_TEX=1 node --test server/tests/resume-templates.test.mjs
  ```
  *(Python is optional for testing only and is never used to render PDFs.)*

</details>

---

## Quick Start

You need **Chrome**, your own **`.pdf` or `.tex` resume**, and **one AI backend**. Runs on **macOS**, **Linux**, and **Windows (WSL2)**.

### 1. Install the local companion

Clone the repo (or use **Code → Download ZIP** and extract it):

```bash
git clone https://github.com/GearlessJoeL/paint-it-black.git
cd paint-it-black
bash scripts/setup.sh
```

- **macOS:** You can also double-click `Setup.command`.
- **Windows:** Run `bash scripts/setup.sh` inside **WSL2**.

The installer automatically prepares Node.js, LaTeX, and background autostart — no manual environment setup required.

### 2. Load the extension in Chrome

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension` folder printed by the installer.
   - **Windows (WSL2):** Convert the printed path inside WSL2 and paste it into Chrome's folder picker:
     ```bash
     wslpath -w '/path/printed/by/setup/extension'
     ```
3. Pin **Paint It Black** to Chrome's toolbar.

### 3. Pick your AI backend & import your resume

Open the **Setup & Settings** tab (it opens automatically on first run):

| Backend Option | How to Set Up |
| :--- | :--- |
| **CLI Subscription** | Sign in to **Codex**, **Claude Code**, or **Antigravity** on the Companion machine. Models and reasoning efforts are discovered automatically. |
| **Direct API Key** | Choose **API key / local endpoint** → select **OpenAI, OpenRouter, Anthropic, or Gemini** → paste your key (stored only in your Chrome profile). |
| **On-Device / Local Server** | Choose **Local endpoint** and enter your OpenAI-compatible server URL. For verified **On this device** Ollama inference, set `PAINT_IT_BLACK_OLLAMA_ORIGIN=http://127.0.0.1:11434` on the Companion and disable Ollama cloud features. |

Click **Test connection**, then import your resume:

1. Select a text-based **`.pdf`** (run OCR first on scanned pages) or a self-contained **`.tex`** file (up to 8 MB).
   - Choosing a file automatically expands the **Template** gallery if you want to try a RenderCV design.
   - `.tex` files compile locally with zero AI calls and keep their own layout by default.
   - `.pdf` files are formatted locally when possible, or converted with masked contact details via your selected AI backend — and verified against lost text before activation.
2. Open the imported PDF preview (and compare against **View original PDF** if importing a PDF), then click **Use this resume**.
   - Need a custom storage path? Expand **Archive folder location** and click **Browse…** to pick any local folder.

> **Tip:** If the setup page opened before the installer finished, click **Reconnect** (or click the retry indicator on the side panel's status chip). For manual starts without Native Messaging, run `npm start -- --pair` and paste the one-time terminal code in Setup.

<details>
<summary><strong>See the Setup & Settings screenshot</strong></summary>

![First-run setup in an earlier demo profile](docs/screenshots/onboarding.png)

</details>

---

## Daily Workflow

### Tailor & refine in chat
- **Capture a job posting:** Open a job tab and click the Paint It Black toolbar icon. Enable automatic capture for common job boards (Greenhouse, Lever, Ashby, Workday, LinkedIn) in Settings, or on any HTTPS careers site choose **Allow this site**, **Load once**, or **Paste manually**.
- **Verified naming:** Before naming a resume, Paint It Black checks the company and position against the posting and browser title. Manual edits via **Edit job details** always take priority.
- **Generate & iterate:** Click **Generate Resume** for a tailored draft, then chat naturally to rewrite summaries or bullets, add/delete/reorder bullets, rewrite skills, or apply `**bold**` formatting.
- **Review before saving:** Every edit appears as a reviewable diff where you can tweak wording inline, pick specific changes, shorten bullets to fit the page target, **Apply**, or **Discard** — and pending previews survive closing the side panel.
- **One-click export:** Click **Save PDF** (or **Save & Download PDF** on a pending preview), or choose a **Direct save folder** in Settings to export automatically.

### Live PDF Preview, Templates & TeX Split-Pane
- Click **Preview** to inspect the rendered PDF in a dedicated viewer window.
- Click **Templates** in the top toolbar to try any of the 9 RenderCV designs live without touching LaTeX code.
- Toggle **TeX** to open the split-pane LaTeX editor with syntax highlighting, diagnostics, autocomplete, and isolated local rendering.
- Adjust the **Page target** for assisted edits (while still being able to save longer manual renders), or restore any earlier revision with **Restore as Latest**.

### Experience Library & Draft Sections
- Open **Experience library** to review bullets from your master resume (including commented-out bullets) or save casual notes (also available via **Save as experience** right in the chat box).
- Click **Format for resume** to polish a note into a resume bullet with factual/ownership review checks, **Use my exact wording** to save without AI, or **Refine in chat** to collaborate on the wording.
- On an active editable draft, you can also **add, replace, or remove entire resume sections** with a full PDF preview before applying.
- Saved experiences are stored locally per master resume and are only reused when you explicitly ask.

### Resumes Archive & Updating Your Master Resume
- Open **Resumes** to search and browse tailored resumes grouped by company and role, jump back to the original listing via **Job Post**, restore earlier versions, or permanently delete old archives.
- **Updating your master:** Import your new master in **Setup & Settings → Use this resume**. New jobs immediately use the updated master while existing drafts stay intact in **Resumes** — when you reopen an older job, choose **Use updated master** or **Keep current draft** (and optionally delete unused previous imports).

---

## Privacy by Design

- **Local files & builds:** Master resumes, tailored drafts, revision history, and `pdfLaTeX` compilation stay on your machine.
- **Contact masking:** Contact headers stay local and recognized contact details are masked before tailoring or PDF-conversion requests are sent to your chosen AI backend.
- **Authenticated loopback companion:** Chrome pairs with the local companion (`127.0.0.1:8787`) via Native Messaging or a one-time pairing code — API keys stay exclusively in your Chrome profile.
- **Opt-in page access:** Job capture permissions are off by default; you decide whether to allow job boards, trust a specific careers site, load a single posting once, or paste manually.

---

## Architecture

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "-apple-system, BlinkMacSystemFont, Segoe UI, Inter, sans-serif", "primaryColor": "#161614", "primaryTextColor": "#faf9f5", "primaryBorderColor": "#161614", "secondaryColor": "#edeae3", "secondaryTextColor": "#161614", "secondaryBorderColor": "#ccc8be", "lineColor": "#161614", "edgeLabelBackground": "#f6f5f1", "tertiaryColor": "#f6f5f1", "textColor": "#161614"}}}%%
flowchart LR
    subgraph Chrome["Chrome Extension"]
        direction TB
        Posting["Job Posting Tab\nOpt-in capture or paste"]
        Panel["Side Panel\nGenerate · Chat · Diff Review"]
        Preview["Preview & TeX Studio\n9 Templates · Save PDF"]
    end

    subgraph Local["Local Companion · 127.0.0.1:8787"]
        direction TB
        Bridge["Native Messaging\nAuto-pair & wake"]
        Companion["Companion Server\nAuth · Contact Masking · Page Fit"]
        Storage["Local Workspace\nMaster · Experience Library · Archives"]
        Latex["Local pdfLaTeX\nIsolated compile & word bounds"]
    end

    subgraph Backends["AI CLI & Model Backends"]
        direction TB
        CLI["Local AI CLI Tools\nCodex · Claude Code · Antigravity"]
        API["Direct API / On-Device Ollama\nOpenAI · Anthropic · Gemini · Local"]
    end

    Posting -->|"JD & title"| Panel
    Panel -. "Pair & wake" .-> Bridge -.-> Companion

    Panel == "1. Auth HTTP\nJD & edit request" ==> Companion
    Companion == "2. Spawn local CLI\nMasked prompt" ==> CLI
    CLI == "3. Structured edits" ==> Companion
    Companion <-->|"Masked prompt\n(optional fallback)"| API

    Companion <--> Storage
    Companion -->|"4. Validate & compile"| Latex
    Latex -->|"5. Verified PDF"| Preview
    Companion -. "Diff card & status" .-> Panel
    Preview -. "Templates & TeX edits" .-> Companion

    classDef ink fill:#161614,stroke:#161614,color:#faf9f5,stroke-width:2px,font-weight:600;
    classDef paper fill:#ffffff,stroke:#ccc8be,color:#161614,stroke-width:1.25px;
    classDef stone fill:#e6e3da,stroke:#8a877e,color:#161614,stroke-width:1px;

    class Panel,Companion,CLI ink;
    class Posting,Preview,Storage,Latex,API paper;
    class Bridge stone;

    style Chrome fill:#f6f5f1,stroke:#ccc8be,color:#161614,stroke-width:1.5px
    style Local fill:#edeae3,stroke:#161614,color:#161614,stroke-width:2px
    style Backends fill:#f6f5f1,stroke:#5e5c55,color:#161614,stroke-width:1.5px,stroke-dasharray:5 3
```

---

## Resources & Credits

- [Changelog](CHANGELOG.md) — Full release and PR history
- [Setup skill for AI agents](.agents/skills/paint-it-black-setup/SKILL.md) — Automated install & troubleshooting guide for coding agents
- [Fictional resume sample](resume-sample/) — Sample LaTeX resume used in demos and tests
- [RenderCV themes](extension/shared/RenderCV-LICENSE.txt) — Bundled under the MIT license

Inspired by [Resume Matcher](https://github.com/srbhr/Resume-Matcher) and [Reactive Resume](https://github.com/reactive-resume/reactive-resume).
