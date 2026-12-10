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

You'll need Chrome, your own resume, and one AI backend. Setup runs on macOS,
Linux, and Windows with WSL2.

### 1. Install the local companion

Use **Code → Download ZIP** and extract the project, or clone it and open the folder:

```bash
git clone https://github.com/GearlessJoeL/paint-it-black.git
cd paint-it-black
```

Run the installer from the project folder. On Windows, run it inside WSL2. On
macOS, you can also open `Setup.command`.

```bash
bash scripts/setup.sh
```

The installer prepares Node.js and LaTeX and sets up the companion to start
automatically.

### 2. Load Paint It Black in Chrome

Open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**.
Select the `extension` folder printed by the installer. On Windows, replace the
example path below with the printed path, run the command inside WSL2, and paste
the result into Chrome's folder picker.

```bash
wslpath -w '/path/printed/by/setup/extension'
```

Pin Paint It Black to your toolbar for easy access.

### 3. Choose your backend and import your resume

In the extension's **Setup & Settings** page, choose how to run the AI:

- **Local agent:** Install and sign in to Codex, Claude Code, or Antigravity on the system running the companion. Then select it in Chrome.
- **API key:** Choose **API key / local endpoint**, select OpenAI, OpenRouter, Anthropic, or Gemini, and paste your key. The **Model** field can use the provider default or a model ID you enter.
- **Local endpoint:** Select **Local endpoint** and enter the URL and port of your running model server. Ollama on its default port works with the URL left blank. Choose a model discovered from the server or enter its ID manually.

Optionally choose a **Reasoning effort** level and click **Test connection** to verify your backend. Under **Your resume**, you can set a custom **Resume archive folder** with **Browse…** (or by entering a local path) before importing.

Choose a text-based PDF or self-contained `.tex` file and click **Import my resume**.
A PDF sends its extracted text to the selected backend for conversion to editable
LaTeX. A `.tex` file compiles locally. Click **Review imported PDF** to check the
one-page result before you start tailoring.

If the setup page opened before the installer finished, click **Reconnect**.

<details>
<summary>See the setup screenshot</summary>

![First-run setup in an earlier demo profile](docs/screenshots/onboarding.png)

</details>

## Tailor a resume

Open a job posting, click the Paint It Black toolbar icon, and select **Generate Resume**.
Review the draft, ask for edits in the sidebar, and click **Save PDF** when it's ready.
During the same Chrome session, returning to a job posting restores its chat, unsent
message, and selected resume version. The sidebar finishes any running request before
switching jobs.

In chat, ask to rewrite a summary or bullet, add, delete, or reorder bullets, rewrite
skills, or apply `**bold**` formatting. Before saving, the sidebar shows a
before/after preview card where you can edit wording inline, check specific items to
apply, shorten bullets in-card if an edit exceeds one page, click **Apply to resume**,
or **Discard** the draft. Use **Save experience** when offered to save a verified
fact for explicit reuse later.

Open **Preview** to inspect the one-page PDF, or toggle **TeX** in the Resume Viewer
to edit the LaTeX source directly, run **Render PDF** locally, and click **Save new
revision**.

Open **Resumes** in the side panel to browse tailored resumes by company and role.
**Quick View** previews the PDF in the list. **Retrieve** opens the selected resume
in the main editor, where you can save a PDF when needed. **Delete** permanently
removes the selected archive and its versions after confirmation. Open **Settings →
Set up & Advanced settings** to switch master resumes, change the **Resume archive
folder**, or toggle **Resume preferences** (**Open Save As when a new PDF is generated**
and **Fast mode**).

To connect a local model server, choose **Local URL** in side panel **Settings**.
Enter the server URL, click **Load models**, choose a model, and use **Test connection**
before saving.

Drafts are archived on your computer. AI requests send the relevant resume content
and job description to the backend you choose.

Open **Experience library** to review bullets from your master resume, including
commented-out bullets, or add a casual note. You can also use **Save as experience**
in the chat box before sending your message. Choose the resume target, then select
**Format for resume** to turn the note into one editable bullet. This sends the
note, target context, and a sample bullet to your selected AI backend.

Review and edit the suggestion, then select **Confirm and save**. If a wording
check flags a changed fact or contribution, revise the bullet or clarify the note
before formatting again. Choose **Use my exact wording** to save without AI, or
**Refine in chat** to work on the note with your chosen AI.

The library stores the original note and approved wording locally under the
selected master resume. Use or reference a saved experience explicitly when you
want to reuse it. Removing an experience stops future reuse. Older PDF revisions
preserve the content you saw at the time.

## Architecture

```mermaid
flowchart TD
    Posting["Job posting in Chrome"] --> Panel["Side panel"]
    Panel <-->|"Local HTTP"| Companion["Local companion · port 8787"]
    Panel -. Wake when needed .-> Wake["Chrome Native Messaging"]
    Wake -.-> Companion
    Master["Master resume and tailoring rules"] --> Companion
    Companion <-->|"Prompt and edits"| AI["Selected AI agent or API"]
    Companion <-->|"Review and explicit reuse"| Memory["Local experience library"]
    Companion --> Apply["Validate edits and fit to one page"]
    Apply --> Compile["Compile with LaTeX"]
    Compile --> Archive["Local PDF and revision history"]
    Archive -->|"PDF via companion"| Preview["Chrome preview and Save PDF"]
```

## Resources

- [Changelog](CHANGELOG.md)
- [Setup skill for AI agents](.agents/skills/paint-it-black-setup/SKILL.md)
- [Fictional computer science resume sample](resume-sample/)

Inspired by [Resume Matcher](https://github.com/srbhr/Resume-Matcher) and
[Reactive Resume](https://github.com/reactive-resume/reactive-resume).
