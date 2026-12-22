import { stripLatexComments } from './latex-comments.js';
import { RENDERCV_DESIGNS } from './rendercv-designs.js';

// Portable pdfLaTeX substitutes for the upstream Typst fonts. Keep margins,
// entry macros and all document contents under the source author's control.
const choices = [
  ['classic', 'Classic', 'Blue headings with a fine trailing rule', 'phv'],
  ['engineeringclassic', 'Engineering Classic', 'Left-aligned name and blue rules', 'lmss'],
  ['engineeringresumes', 'Engineering Résumés', 'Compact serif type and black rules', 'ptm'],
  ['harvard', 'Harvard', 'Centered headings between fine lines', 'ptm'],
  ['moderncv', 'ModernCV', 'Blue bars and a left-aligned name', 'lmr'],
  ['sb2nov', 'Sb2nov', 'Traditional serif type and open bullets', 'lmr'],
  ['ink', 'Ink', 'Plum small caps and a left-aligned name', 'ptm'],
  ['opal', 'Opal', 'Centered teal headings and open bullets', 'phv'],
  ['ember', 'Ember', 'Brick red headings and diamond bullets', 'lmss'],
];

export const RESUME_TEMPLATES = choices.map(([id, name, description, font]) => ({
  id, name, description, font, color: RENDERCV_DESIGNS[id].color,
}));

export function resumeTemplate(id) {
  const template = RESUME_TEMPLATES.find(item => item.id === id);
  if (!template) throw new Error('Choose an available resume template.');
  return template;
}

const tex = String.raw;
// Using math mode for a bullet would pull in every math font of the
// uploaded document (e.g. the optional RSFS fonts with mathptmx).
const bullets = {
  '•': tex`\textbullet`,
  '●': tex`\usefont{OMS}{cmsy}{m}{n}\symbol{15}`,
  '◦': tex`\usefont{OMS}{cmsy}{m}{n}\symbol{14}`,
  '◆': tex`\usefont{OMS}{cmsy}{m}{n}\symbol{5}`,
};
const start = '% Paint It Black template ';
const end = '% End Paint It Black template';
const beginDocument = /\\begin\s*\{document\}/g;

function headingStyle(d, compact) {
  const centered = d.heading.startsWith('centered_');
  const uppercase = d.caps && centered;
  const style = [
    tex`\normalfont\fontsize{${d.size}}{1.2em}\selectfont\color{pibAccent}`,
    d.bold ? tex`\bfseries` : '',
    d.caps && !uppercase ? tex`\scshape` : '',
    centered ? tex`\filcenter` : '',
  ].join('');
  const line = tex`\leaders\hrule height .37em depth -.33em\hfill`;
  const types = {
    with_partial_line: tex`#1\enspace\hrulefill`,
    with_full_line: '#1',
    centered_with_centered_partial_line: tex`\null${line}\enspace#1\enspace${line}\null`,
    moderncv: tex`\rule[.23em]{.12\linewidth}{.28em}\enspace#1`,
    without_line: '#1',
    centered_without_line: uppercase ? tex`\MakeUppercase{#1}` : '#1',
  };
  const rule = d.heading === 'with_full_line' ? tex`[\titlerule]` : '';
  return tex`\newcommand{\pibSection}[1]{${types[d.heading]}}
\titleformat{\section}[block]{${style}}{}{0pt}{\pibSection}${rule}
\titlespacing*{\section}{0pt}${compact ? '{6pt}{0pt}' : tex`{.8\baselineskip}{3pt}`}`;
}

// Only the first centered contact block gets name and alignment treatment.
// Later centered material and custom header commands retain their own styling.
function headerStyle(d, font) {
  const name = tex`\fontfamily{${font}}\fontsize{${d.nameSize}}{${parseInt(d.nameSize, 10) + 3}pt}\selectfont${d.boldName ? '\\bfseries' : '\\mdseries'}`;
  return tex`\newcommand{\pibName}{${name}\renewcommand{\scshape}{\upshape}}
\AddToHookNext{cmd/center/after}{${d.align === 'left' ? '\\raggedright' : ''}\color{pibAccent}%
\renewcommand{\LARGE}{\pibName}\renewcommand{\huge}{\pibName}\renewcommand{\Huge}{\pibName}}`;
}

function block({ id, font }, header, compact) {
  const design = RENDERCV_DESIGNS[id];
  const d = compact ? { ...design, size: '1.15em', nameSize: '21pt' } : design;
  return [
    start + id + (header ? ' header' : '') + (compact ? ' compact' : ''),
    tex`\usepackage{xcolor,titlesec}`,
    tex`\definecolor{pibAccent}{HTML}{${d.color.slice(1)}}`,
    tex`\renewcommand{\familydefault}{${font}}`,
    tex`\renewcommand{\labelitemi}{\textcolor{pibAccent}{${bullets[d.bullet]}}}`,
    headingStyle(d, compact),
    ...(header ? [headerStyle(d, id === 'ember' ? 'ptm' : font)] : []),
    end, '',
  ].join('\n');
}

export function resumeTemplateId(source) {
  const match = /% Paint It Black template ([a-z0-9]+)(?: header)?(?: compact)?\r?\n/.exec(source);
  return match && RESUME_TEMPLATES.some(item => item.id === match[1]) ? match[1] : 'original';
}

export function applyResumeTemplate(source, id) {
  const template = id === 'original' ? null : resumeTemplate(id);
  const clean = stripLatexComments(source, { maskLiterals: true });
  const boundaries = [...clean.matchAll(beginDocument)];
  if (boundaries.length !== 1 || !/\\documentclass\b/.test(clean.slice(0, boundaries[0].index))) {
    throw new Error('Complete the LaTeX document before choosing a template.');
  }
  const boundary = boundaries[0];
  let prefix = source.slice(0, boundary.index);
  const body = source.slice(boundary.index);
  const first = prefix.indexOf(start);
  if (first !== -1 || prefix.includes(end)) {
    const current = resumeTemplateId(prefix);
    const existing = prefix.slice(first).replaceAll('\r\n', '\n');
    const flags = existing.split('\n', 1)[0].split(' ');
    // Never discard handwritten changes, including text between marker lines.
    if (first === -1 || current === 'original' || prefix.indexOf(end) < first ||
        existing !== block(resumeTemplate(current), flags.includes('header'), flags.includes('compact'))) {
      throw new Error('The template block has been edited. Review or remove that block before switching templates.');
    }
    prefix = prefix.slice(0, first);
  }
  if (!template) return prefix + body;
  const content = clean.slice(boundary.index + boundary[0].length);
  const header = /^\s*\\begin\s*\{center\}/.test(content);
  // Respect a source that already requests tighter-than-single line spacing.
  // Keep the body size, line spacing, entry macros and margins unchanged.
  const compact = /\\(?:setstretch|linespread)\s*\{\s*0?\.\d+\s*\}/.test(clean.slice(0, prefix.length));
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const result = prefix + block(template, header, compact).replaceAll('\n', newline) + body;
  if (new TextEncoder().encode(result).length > 512 * 1024) throw new Error('This template would exceed the 512 KiB TeX limit.');
  return result;
}
