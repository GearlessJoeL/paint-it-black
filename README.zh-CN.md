<div align="center">

<img src="extension/icons/icon-128.png" alt="Paint It Black 图标" width="68" height="68" />

# Paint It Black

<p><a href="README.md">English</a> · <strong>简体中文</strong></p>

**直接在 Chrome 里按当前岗位定制你的 LaTeX 简历 —— 自带 AI 后端，文件与编译全程留在本地。**

打开招聘页面，点击 **Generate Resume**，在对话中打磨细节、一键切换模板，导出清爽的一页式 PDF。

<p>
  <a href="https://www.youtube.com/watch?v=KjYwS-nflNw"><img alt="在 YouTube 观看演示" src="https://img.shields.io/badge/YouTube-观看演示-FF0000?style=flat-square&logo=youtube&logoColor=white" /></a>
  <img alt="Chrome 扩展" src="https://img.shields.io/badge/Chrome-Extension-111111?style=flat-square&logo=googlechrome&logoColor=white" />
  <img alt="支持系统" src="https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20WSL2-333333?style=flat-square" />
  <img alt="自带 AI" src="https://img.shields.io/badge/AI-CLI%20%7C%20API%20%7C%20Ollama-111111?style=flat-square" />
  <img alt="本地 pdfLaTeX" src="https://img.shields.io/badge/PDF-Local%20pdfLaTeX-333333?style=flat-square" />
</p>

[演示](#演示) · [核心亮点](#核心亮点) · [9 套内置模板](#9-套一键切换的简历模板) · [快速开始](#快速开始) · [日常工作流](#日常工作流) · [隐私设计](#本地优先与隐私保护) · [架构](#系统架构)

</div>

---

## 演示

[![在 YouTube 观看 Paint It Black 演示视频](https://img.youtube.com/vi/KjYwS-nflNw/maxresdefault.jpg)](https://www.youtube.com/watch?v=KjYwS-nflNw)

<p align="center">
  <a href="https://www.youtube.com/watch?v=KjYwS-nflNw"><strong>▶ 在 YouTube 观看完整演示</strong></a>
</p>

### 快速工作流预览

![Jane Doe 在 Chrome 中使用 Paint It Black 为 Northline 的后端工程师岗位定制简历、审阅修改并保存 PDF](docs/screenshots/sidepanel-workflow.gif)

Jane 的草稿里写到她将 API 延迟从 **240 ms 降到了 90 ms**。Northline 岗位还进一步关注排查性能瓶颈的方法——Jane 在对话中补充了自己的链路追踪发现，逐条审阅后再应用到简历中。

*演示中的求职者与岗位均为虚构，AI 与 Companion 响应经过加速模拟。*

<details>
<summary><strong>查看 Jane 为 Northline 生成的一页简历成品</strong></summary>

![使用 Harvard 模板生成的 Jane Doe 简历，首条经历说明了如何定位重复的 PostgreSQL 查询并使用 Redis 缓存](docs/screenshots/resume-preview.png)

</details>

## 为什么叫 "Paint It Black"？

> *"I see a red door and I want it painted black / No colors anymore, I want them to turn black."* — The Rolling Stones

每次投递新岗位，都像是在反复重写同一份 LaTeX 经历，只为通过 ATS 筛选并突出重点。既然手头已经有 AI Agent 订阅和 API Key，我干脆停掉了 Simplify，做了 Paint It Black，把自己的 AI 直接带进 Chrome。

**告别额外的 SaaS 订阅费。打开岗位标签页，点击 Generate，直接投递。**

---

## 核心亮点

| | |
| :--- | :--- |
| **自带 AI，零额外订阅** | 支持 **Codex CLI**、**Claude Code CLI**、**Antigravity CLI**、直连 API Key（**OpenAI、Anthropic、Gemini、OpenRouter**），以及经校验的**本地 Ollama**。 |
| **基于事实的对话式修改** | 用自然语言改写摘要或要点，增删/重排条目、调整技能栏、应用 `**加粗**`；所有修改先以可编辑对比卡片呈现，经你确认才会写入草稿。 |
| **9 套可逆简历模板** | 在 **Resume Preview → Templates** 缩略图画廊（或导入简历时）一键预览并切换 9 套 RenderCV 风格，随时无损切回 **Original layout**。 |
| **本地优先与隐私保护** | 简历文件、版本历史和 `pdfLaTeX` 编译全部留在本地；联系方式页眉保留在本地，发往 AI 前自动脱敏已识别的联系信息，页面抓取默认关闭、按需授权。 |
| **内置 PDF 与 TeX 工作室** | 原生 PDF 预览、显式页数目标（Page target）、ATS 友好的词边界排版、分屏 LaTeX 编辑器（含语法诊断与自动补全）及可恢复版本历史。 |
| **智能简历库与经历库** | 按公司与岗位浏览历史简历、一键跳转原始 **Job Post**、管理可复用经历与整节增删改，更新主简历（Master）时保留过往草稿不丢失。 |

---

## 9 套一键切换的简历模板

在简历预览窗口顶部工具栏点击 **Templates**（或在 Setup 导入简历时选择），即可携带当前所有修改在本地实时预览不同风格 —— **无需消耗 AI 额度，也无需注册 RenderCV 账号**。

| | | |
| :---: | :---: | :---: |
| ![Classic](extension/shared/template-previews/classic.png)<br>**Classic**<br><sub>蓝色章节标题配细横线</sub> | ![Engineering Classic](extension/shared/template-previews/engineeringclassic.png)<br>**Engineering Classic**<br><sub>左对齐姓名与蓝色分隔线</sub> | ![Engineering Résumés](extension/shared/template-previews/engineeringresumes.png)<br>**Engineering Résumés**<br><sub>紧凑衬线字体与利落黑线</sub> |
| ![Harvard](extension/shared/template-previews/harvard.png)<br>**Harvard**<br><sub>居中标题配两侧细线</sub> | ![ModernCV](extension/shared/template-previews/moderncv.png)<br>**ModernCV**<br><sub>蓝色色块条与左对齐姓名</sub> | ![Sb2nov](extension/shared/template-previews/sb2nov.png)<br>**Sb2nov**<br><sub>经典衬线与空心项目符号</sub> |
| ![Ink](extension/shared/template-previews/ink.png)<br>**Ink**<br><sub>梅紫色小型大写标题</sub> | ![Opal](extension/shared/template-previews/opal.png)<br>**Opal**<br><sub>居中青绿色标题与空心符号</sub> | ![Ember](extension/shared/template-previews/ember.png)<br>**Ember**<br><sub>砖红色标题与菱形项目符号</sub> |

- 点击任意缩略图立即在本地渲染预览；满意后点击 **Apply** 保存为新版本，或点击 **Discard** 撤销。
- 随时可选择 **Original layout** 还原该草稿原有的 LaTeX 排版，同时完整保留你改好的文字内容。

<details>
<summary><strong>模板适配与 PDF 排版技术细节</strong></summary>

- 这 9 套样式改编自 [RenderCV](https://github.com/rendercv/rendercv) 的 Classic、Engineering Classic、Engineering Résumés、Harvard、ModernCV、Sb2nov、Ink、Opal 与 Ember 主题，并针对本地 `pdfLaTeX` 做了移植。它们只调整标准章节标题、项目符号和居中姓名块，保留你的正文结构、页边距与自定义条目宏。
- 纯切换模板时会自动保留当前版本已应用的经历库条目；TeX 编辑器也会保护你在模板区块内手写的自定义修改。
- 新渲染的 PDF 会显式写入词间空格、关闭基础拉丁字母字距微调与连字，并保持连字符关键词不被拆散，帮助 ATS 与 PDF 解析器准确识别单词边界。若换行略有变化，请在点击 **Apply** 前检查预览；在 Companion 外部自行编译 `.tex` 则沿用你自己的编译器配置。
- [样式配置](extension/shared/rendercv-designs.js)遵循 [RenderCV MIT 许可证](extension/shared/RenderCV-LICENSE.txt)内置。如需从[固定上游版本](https://github.com/rendercv/rendercv/tree/d7414127c931a3b6095017bcf95e44d0e61798bd)同步，可运行 `node scripts/import-rendercv-themes.mjs /path/to/rendercv`。
- 如需同时用 PDF.js 与 `pypdf` 运行可选的 PDF 文本提取回归测试，请将 `PAINT_PYPDF_PYTHON` 指向已安装 `pypdf` 的 Python 路径并执行：
  ```bash
  PAINT_REQUIRE_NATIVE_TEX=1 node --test server/tests/resume-templates.test.mjs
  ```
  *（Python 仅用于可选测试，PDF 渲染过程不依赖 Python。）*

</details>

---

## 快速开始

只需准备 **Chrome**、一份自己的 **`.pdf` 或 `.tex` 简历**，以及**任意一个 AI 后端**。支持 **macOS**、**Linux** 与 **Windows（WSL2）**。

### 1. 安装本地 Companion

克隆仓库（或点击 **Code → Download ZIP** 下载并解压），在项目根目录运行安装脚本：

```bash
git clone https://github.com/GearlessJoeL/paint-it-black.git
cd paint-it-black
bash scripts/setup.sh
```

- **macOS：** 也可以直接双击项目文件夹中的 `Setup.command`。
- **Windows：** 请在 **WSL2** 终端中运行 `bash scripts/setup.sh`。

安装脚本会自动准备 Node.js、LaTeX 与开机自启服务，无需手动折腾环境。

### 2. 在 Chrome 中加载扩展

1. 打开 `chrome://extensions`，开启右上角 **开发者模式（Developer mode）**。
2. 点击 **加载已解压的扩展程序（Load unpacked）**，选择安装脚本输出的 `extension` 目录路径。
   - **Windows（WSL2）：** 在 WSL2 中把脚本打印的路径转换为 Windows 路径后粘贴到 Chrome 文件夹选择框：
     ```bash
     wslpath -w '/path/printed/by/setup/extension'
     ```
3. 将 **Paint It Black** 固定到 Chrome 工具栏。

### 3. 选择 AI 后端并导入简历

打开扩展的 **Setup & Settings** 页面（首次加载会自动弹出）：

| 后端方式 | 配置说明 |
| :--- | :--- |
| **CLI 订阅（推荐）** | 在运行 Companion 的环境中登录 **Codex**、**Claude Code** 或 **Antigravity**，扩展会自动发现可用模型与推理强度（Reasoning effort）。 |
| **直连 API Key** | 选择 **API key / local endpoint** → 选择 **OpenAI、OpenRouter、Anthropic 或 Gemini** → 粘贴你的 Key（仅保存在当前 Chrome 配置文件中）。 |
| **本地 / 端侧模型** | 选择 **Local endpoint** 并填写兼容 OpenAI 的服务地址。如需启用经校验的本机 **On this device** Ollama 推理，请在 Companion 环境设置 `PAINT_IT_BLACK_OLLAMA_ORIGIN=http://127.0.0.1:11434` 并关闭 Ollama 云端功能。 |

点击 **Test connection** 验证连通性，然后导入简历：

1. 选择一份文本可选中的 **`.pdf`**（扫描版请先做 OCR）或独立可编译的 **`.tex`** 文件（最大 8 MB）。
   - 选好文件后会自动展开 **Template** 模板画廊，方便你挑选 RenderCV 样式。
   - `.tex` 文件完全在本地编译，不调用 AI，默认保留原有版式。
   - `.pdf` 文件会优先尝试本地直接排版，或在对联系信息脱敏后交由所选 AI 转为可编辑 LaTeX，并校验页面防止内容遗漏。
2. 打开导入后的 PDF 预览核对内容（导入 PDF 时还可点开 **View original PDF** 对照原稿），确认无误后点击 **Use this resume**。
   - 如需自定义简历存档位置，可展开 **Archive folder location** 点击 **Browse…** 选择任意本地文件夹。

> **提示：** 如果安装脚本还没跑完就打开了设置页，点击 **Reconnect**（或点击侧边栏状态按钮上的重试图标）即可重连。若不用 Native Messaging 而手动启动服务，请运行 `npm start -- --pair`，再将终端打印的一次性配对码填回 Setup 页面。

<details>
<summary><strong>查看 Setup & Settings 页面截图</strong></summary>

![早期演示配置下的首次引导与设置页](docs/screenshots/onboarding.png)

</details>

---

## 日常工作流

### 在侧边栏对话定制简历
- **抓取岗位描述（JD）：** 打开招聘页并点击工具栏中的 Paint It Black 图标。可在 Settings 中为常见招聘平台（Greenhouse、Lever、Ashby、Workday、LinkedIn）开启自动抓取；访问其他 HTTPS 招聘站时，面板会提供 **Allow this site**（长期允许该站）、**Load once**（仅抓取本次）或 **Paste manually**（手动粘贴）。
- **智能核验命名：** 生成新简历前会自动核对公司名与职位名，避免把岗位编号误当成公司；你通过 **Edit job details** 手动修改的内容始终优先。
- **一键生成与对话迭代：** 点击 **Generate Resume** 生成初稿，之后直接在聊天框里提出要求——改写摘要/要点、增删或重排条目、重写技能栏、给关键词加粗（`**bold**`）。
- **先审阅再写入：** 每次修改都会以可审阅卡片呈现，支持原地编辑措辞、勾选要应用的条目、超页时精简条目，再决定 **Apply** 或 **Discard**；关闭侧边栏后待审预览也不会丢失。
- **一键导出 PDF：** 点击 **Save PDF**（待审状态下为 **Save & Download PDF**），或在 Settings 中设置 **Direct save folder** 自动写入指定目录。

### 实时 PDF 预览、模板画廊与 TeX 分屏编辑
- 点击 **Preview** 在独立预览窗口查看高清 PDF。
- 点击顶部工具栏 **Templates**，无需进入代码模式即可在 9 套 RenderCV 模板之间实时切换预览。
- 打开 **TeX** 开关即可进入左右分屏 LaTeX 编辑器，内置语法高亮、编译诊断、宏命令补全与隔离式本地渲染。
- 可按需调整 **Page target**（辅助编辑的页数上限），也支持通过 **Restore as Latest** 恢复任意历史版本。

### 经历库（Experience Library）与整节编辑
- 打开 **Experience library** 可集中查看主简历中的条目（包括被注释掉的经历），或记录零散素材（在聊天输入框旁也可直接点 **Save as experience**）。
- 点击 **Format for resume** 将随手记润色为符合简历风格的条目并做事实与归属核验；也可勾选 **Use my exact wording** 原样保存（不经过 AI），或点 **Refine in chat** 转到对话细磨。
- 打开可编辑草稿时，还支持直接**新增、替换或删除整个简历章节**，并在应用前生成完整 PDF 预览。
- 已保存的经历按主简历隔离存放在本地，只会在你明确要求时才被复用。

### 历史简历库与更新主简历
- 打开 **Resumes** 按公司与岗位检索全部定制简历，点 **Job Post** 一键回到原招聘页面，或恢复旧版本 / 永久删除不再需要的存档。
- **更新主简历（Master）：** 在 **Setup & Settings** 导入新文件并点击 **Use this resume**。新岗位立即生效，过往草稿完整保留在 **Resumes** 中；重开旧岗位时可自由选择 **Use updated master** 或 **Keep current draft**，并可快捷清理未被引用的旧主简历。

---

## 本地优先与隐私保护

- **文件与编译全本地：** 主简历、定制草稿、版本历史与 `pdfLaTeX` 编译均只发生在你的电脑上。
- **联系方式脱敏：** 联系方式页眉保留在本地，发送到所选 AI 后端进行定制或 PDF 转换前会自动遮蔽已识别的个人联系信息。
- **受保护的本地通信：** Chrome 通过 Native Messaging 或一次性终端配对码与本地 Companion（`127.0.0.1:8787`）鉴权通信；API Key 仅保存在你的 Chrome 配置文件内。
- **页面权限默认关闭：** 扩展不会静默读取任意网页，只有你主动授权招聘平台、信任特定站点、选择仅读取一次或手动粘贴时才会获取 JD。

---

## 系统架构

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "-apple-system, BlinkMacSystemFont, Segoe UI, Inter, PingFang SC, sans-serif", "primaryColor": "#161614", "primaryTextColor": "#faf9f5", "primaryBorderColor": "#161614", "secondaryColor": "#edeae3", "secondaryTextColor": "#161614", "secondaryBorderColor": "#ccc8be", "lineColor": "#161614", "edgeLabelBackground": "#f6f5f1", "tertiaryColor": "#f6f5f1", "textColor": "#161614"}}}%%
flowchart LR
    subgraph Chrome["Chrome 扩展"]
        direction TB
        Posting["招聘岗位标签页\n按需抓取或手动粘贴"]
        Panel["侧边栏 Side Panel\n生成 · 对话 · 审阅卡片"]
        Preview["预览与 TeX 工作室\n9 套模板 · 导出 PDF"]
    end

    subgraph Local["本地 Companion 服务 · 127.0.0.1:8787"]
        direction TB
        Bridge["Native Messaging\n自动配对与唤醒"]
        Companion["Companion HTTP 服务\n鉴权 · 隐私脱敏 · 页数适配"]
        Storage["本地工作区\n主简历 · 经历库 · 历史版本"]
        Latex["本地 pdfLaTeX\n隔离编译与词边界优化"]
    end

    subgraph Backends["AI 命令行工具与模型后端"]
        direction TB
        CLI["本地 AI 命令行工具\nCodex · Claude Code · Antigravity"]
        API["直连 API / 本地 Ollama\nOpenAI · Anthropic · Gemini · Local"]
    end

    Posting -->|"JD 与职位标题"| Panel
    Panel -. "配对与唤醒" .-> Bridge -.-> Companion

    Panel == "1. 本地鉴权 HTTP\n岗位与修改指令" ==> Companion
    Companion == "2. 调用本地 CLI\n脱敏后的提示词" ==> CLI
    CLI == "3. 返回结构化修改" ==> Companion
    Companion <-->|"脱敏提示词\n（可选后端）"| API

    Companion <--> Storage
    Companion -->|"4. 校验并本地编译"| Latex
    Latex -->|"5. 生成已校验 PDF"| Preview
    Companion -. "对比卡片与状态" .-> Panel
    Preview -. "切换模板与 TeX 编辑" .-> Companion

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

## 相关资源与致谢

- [更新日志（Changelog）](CHANGELOG.md) — 完整版本与 PR 记录
- [AI Agent 安装技能（Setup Skill）](.agents/skills/paint-it-black-setup/SKILL.md) — 供编程 Agent 自动安装与排错的指引
- [虚构简历示例](resume-sample/) — 用于演示与测试的示例 LaTeX 简历
- [RenderCV 主题许可](extension/shared/RenderCV-LICENSE.txt) — 遵循 MIT 协议内置

灵感来自 [Resume Matcher](https://github.com/srbhr/Resume-Matcher) 与 [Reactive Resume](https://github.com/reactive-resume/reactive-resume)。
