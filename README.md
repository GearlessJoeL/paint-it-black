# Paint It Black

Tailor your resume to the job posting open in Chrome. Generate a draft in the
side panel, refine it in chat, and save a one-page PDF.

## Why "Paint It Black"?

> *"I see a red door and I want it painted black / No colors anymore, I want them to turn black."* — The Rolling Stones

Every job posting felt like another round of rewriting the same LaTeX bullets to
get past ATS filters and stand out. I already had AI agents and API keys, so I
dropped Simplify and built Paint It Black to use them right in Chrome.

*No more Simplify subscription. Open a job tab, click Generate, and ship.*

![Paint It Black workflow: open a job posting, generate, edit, and save a resume](docs/screenshots/sidepanel-workflow.gif)

*Demo with a fictional resume and job posting. AI wait times are shortened.*

<details>
<summary>See the full PDF preview</summary>

![One-page PDF from the fictional resume demo](docs/screenshots/resume-preview.png)

</details>

## Get started

Paint It Black works on macOS, Linux, and Windows with WSL2. You'll need Chrome,
your own PDF or self-contained LaTeX resume, and one of these AI backends:

- A signed-in local agent: Codex, Claude Code, or Antigravity.
- An API key for OpenAI, OpenRouter, Anthropic, or Gemini, or a local model endpoint such as Ollama.

1. Clone or download this repo. On macOS, open `Setup.command`. On Linux or inside WSL2, run `bash scripts/setup.sh` from the project folder. Setup prepares Node.js and LaTeX and starts the local companion.
2. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**. Choose the `extension` folder printed by setup. For Windows Chrome, open the WSL folder through `\\wsl.localhost\<Distro>\`.
3. In the setup page, choose your AI backend and import your resume. A PDF is converted to editable LaTeX. A `.tex` file is compiled locally.

<details>
<summary>See the setup screenshot</summary>

![First-run setup in an earlier demo profile](docs/screenshots/onboarding.png)

</details>

## Tailor a resume

Open a job posting, click the Paint It Black toolbar icon, and select **Generate Resume**.
Review the draft, ask for edits in the sidebar, and click **Save PDF** when it's ready.

Drafts are archived on your computer. AI requests send the relevant resume content
and job description to the backend you choose.

## Architecture

```mermaid
flowchart TD
    Posting["Job posting in Chrome"] --> Panel["Side panel"]
    Panel <-->|"Local HTTP"| Companion["Local companion · port 8787"]
    Panel -. Wake when needed .-> Wake["Chrome Native Messaging"]
    Wake -.-> Companion
    Master["Master resume and tailoring rules"] --> Companion
    Companion <-->|"Prompt and edits"| AI["Selected AI agent or API"]
    Companion --> Compile["Compile with LaTeX"]
    Compile --> Archive["Local PDF and revision history"]
    Archive -->|"PDF via companion"| Preview["Chrome preview and Save PDF"]
```

## Resources

- [Setup skill for AI agents](.agents/skills/paint-it-black-setup/SKILL.md)
- [Fictional computer science resume sample](resume-sample/)

Inspired by [Resume Matcher](https://github.com/srbhr/Resume-Matcher).
