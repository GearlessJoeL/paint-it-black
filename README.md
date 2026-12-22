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

- **CLI subscription:** Install and sign in to Codex, Claude Code, or Antigravity on the system running the Companion. These CLIs can use hosted inference.
- **API key:** Choose **API key / local endpoint**, select OpenAI, OpenRouter, Anthropic, or Gemini, and paste your key. The **Model** field can use the provider default or a model ID you enter.
- **Local endpoint:** Enter the address of your OpenAI-compatible model server. For **On this device**, configure `PAINT_IT_BLACK_OLLAMA_ORIGIN=http://127.0.0.1:11434` for the Companion, disable Ollama cloud features, and select an installed model. Settings distinguish verified on-device inference from other endpoints.

Optionally choose a **Reasoning effort** level and click **Test connection** to verify your backend. Under **Your resume**, you can set a custom **Resume archive folder** with **Browse…** (or by entering a local path) before importing.

Choose a text-based PDF or self-contained `.tex` file. To try a different design,
expand **Resume template** and select a preview before clicking **Import my resume**.
Run OCR first if any part of a PDF is a scan. A large image with too little
selectable text can block the import to prevent silent omissions.

With a local endpoint selected, the Companion can format some PDFs directly
when it recognizes headings, dated jobs and bullet lists. Otherwise, it masks
recognized contact details and sends the extracted text to the selected backend
for conversion. The Companion checks the compiled page for lost text and
contact details. A `.tex` file compiles locally and keeps its own layout by default.

Setup shows how many editable bullets it found and warns when a template has
no fields for automatic tailoring. Open the PDF preview and compare
names, jobs, dates and numbers with the original before clicking **Use this resume**.
Discard the review to try another template.

If the setup page opened before the installer finished, click **Reconnect**.
For a manual start without Native Messaging, run `npm start -- --pair` and enter
the one-time terminal code in Setup.

<details>
<summary>See the setup screenshot</summary>

![First-run setup in an earlier demo profile](docs/screenshots/onboarding.png)

</details>

## Change a resume template

For an existing editable draft, open **Resume Preview → TeX → Template**.
Selecting a style renders a local preview with your current edits. Check the
page count, line breaks and **Apply saved experience** setting, then click
**Apply** to save a revision. **Original layout** restores the draft's own
TeX layout while keeping your wording. A template change alone retains any
already-published experience in that revision. To customize the generated style block by hand, switch
templates first. The editor protects handwritten changes inside that block.

The nine designs adapt [RenderCV](https://github.com/rendercv/rendercv)'s
Classic, Engineering Classic, Engineering Résumés, Harvard, ModernCV, Sb2nov,
Ink, Opal and Ember themes for pdfLaTeX. They style standard section titles,
bullets and centered name blocks. They keep your document body, margins and
entry commands. Local fonts and custom TeX commands can change the appearance
from the examples. TeX sources with reduced line spacing use smaller headings
to keep compact layouts. Switching styles needs no model or RenderCV account.

In Setup, **Keep original template and layout** is the default for TeX.
For a PDF, use **View original PDF** or **Save original PDF** during import
review for an exact copy. The editable conversion rebuilds the layout.
Use the original TeX file to retain custom formatting while editing.

The local Companion writes explicit word spaces to newly rendered PDFs and
disables letter-pair kerning and ligatures for basic Latin letters. It also
keeps hyphenated keywords together by default. These settings help PDF
readers recognize word boundaries. They can shift line breaks,
so check the preview before applying. Saved TeX and earlier PDFs stay unchanged.
Compiling the TeX outside the Companion uses your own compiler settings.

To run the PDF extraction regression with both PDF.js and pypdf, set
`PAINT_PYPDF_PYTHON` to a Python executable with pypdf installed and run
`PAINT_REQUIRE_NATIVE_TEX=1 node --test server/tests/resume-templates.test.mjs`.
Python is optional for testing and is not used to render PDFs.

The [design settings](extension/shared/rendercv-designs.js) are bundled with
the [RenderCV MIT license](extension/shared/RenderCV-LICENSE.txt). To refresh
them from the [pinned source](https://github.com/rendercv/rendercv/tree/d7414127c931a3b6095017bcf95e44d0e61798bd),
run `node scripts/import-rendercv-themes.mjs /path/to/rendercv`.

## Tailor a resume

Open a job posting, click the Paint It Black toolbar icon, and select **Generate Resume**.
The first result is saved locally. Click **Save PDF** or set a Direct save folder
to export it automatically. Allow automatic capture for common job boards or a
specific careers site in Settings. On other HTTPS careers sites, the panel offers
**Allow this site** for future visits, **Load once** for the current posting, or
**Paste manually**; until you allow the site, the panel's **Refresh** button
reopens these choices. On other tabs, invoke the toolbar, shortcut, or context
menu again, or paste the job description.

Before naming a new resume, the model checks the captured company and position
against the job description and browser title. Use **Edit job details** to correct
either field. Your edits take priority. If a field is still missing after analysis,
the panel opens the editor so you can fill it in before saving.

In chat, ask to rewrite a summary or bullet, add, delete, or reorder bullets, rewrite
skills, or apply `**bold**` formatting. Before saving, the sidebar shows a
review where you can edit wording inline, select changes, shorten bullets to fit,
apply, or discard the preview. Pending previews stay available after closing the
panel. Use **Save experience** when offered to save a verified fact for explicit
reuse later.

Open **Preview** to inspect the PDF or toggle **TeX** to edit the LaTeX source and
render it locally. The **Page target** sets the limit for assisted edits. You can
keep that target and save a longer manual render. Use **Save & Download PDF** to
apply and export the preview in one action.

The conversation records completed actions such as applying edits, discarding a
preview, restoring a version and saving a PDF. These entries stay in the browser
session and are excluded from the conversation sent to the model.

Open **Resumes** in the side panel to browse tailored resumes by company and role.
**View** opens the selected resume in the editor or the PDF viewer for read-only
archives. **Job Post** opens the original listing when its link is available.
**Restore as Latest** adds an older version to the same history. **Delete** permanently
removes the selected archive and its versions after confirmation. Open **Settings →
Set up & Advanced settings** to switch master resumes, change the **Resume archive
folder**, or toggle **Resume preferences** (**Open Save As when a new PDF is generated**
and **Fast mode**).

To connect a local model server, choose **Local URL** in side panel **Settings**.
Enter the server URL, click **Load models**, choose a model, and use **Test connection**
before saving.

Drafts are archived on your computer. AI requests send the relevant resume content,
job description, company, position and available page title to the backend you choose.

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

### Update your master resume

When upgrading Paint It Black, update the local companion and reload the Chrome
extension together so the panel can identify each draft’s master.

In Setup, choose the new file, click **Import my resume**, check the preview and
click **Use this resume**. New jobs use this master immediately. Setup shows both
import dates and offers **Delete previous master** for an unused managed import.
You can keep the previous import even when deletion is available.

When you open a job linked to an earlier master, choose **Use updated master**,
then **Generate Resume**. The job details stay in the panel. The earlier draft,
versions and pending preview remain available in **Resumes**. To continue editing
the earlier draft, choose **Keep current draft**. You can choose **Switch master**
later from the job header.

## Architecture

```mermaid
flowchart TD
    Posting["Job posting in Chrome"] --> Panel["Side panel"]
    Panel <-->|"Authenticated local HTTP"| Companion["Local companion · port 8787"]
    Panel -. Pair and wake .-> Wake["Chrome Native Messaging"]
    Wake -.-> Companion
    Master["Master resume and tailoring rules"] --> Companion
    Companion <-->|"Prompt and edits"| AI["Selected AI agent or API"]
    Companion <-->|"Review and explicit reuse"| Memory["Local experience library"]
    Companion --> Apply["Validate edits and fit to the page target"]
    Apply --> Compile["Compile with LaTeX"]
    Compile --> Archive["Verified PDF and local revision history"]
    Archive -->|"PDF via companion"| Preview["Chrome preview and Save PDF"]
```

## Resources

- [Changelog](CHANGELOG.md)
- [Setup skill for AI agents](.agents/skills/paint-it-black-setup/SKILL.md)
- [Fictional computer science resume sample](resume-sample/)

Inspired by [Resume Matcher](https://github.com/srbhr/Resume-Matcher) and
[Reactive Resume](https://github.com/reactive-resume/reactive-resume).
