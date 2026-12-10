import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractCustomMacros,
  getTexSuggestions,
  highlightTexLines,
  lintTexSource,
} from '../../extension/preview/tex-intelligence.js';

test('lintTexSource returns zero diagnostics for a valid LaTeX resume with tables, URLs, macros, math, and escapes', () => {
  const validTex = String.raw`\documentclass{article}
\newcommand{\resumeItem}[1]{\item\small{#1}}
\renewcommand{\headrulewidth}{0pt}
\begin{document}
\section{Experience}
% Unescaped & _ # % inside comments are ignored
\href{https://example.com/some_path?a=1&b=2#sec}{Portfolio Link}
\url{https://github.com/user_name/repo_1}
\begin{itemize}
  \resumeItem{Improved API latency by 40\% \& reduced cost by \$12K for C\# / R\&D teams.}
  \item Throughput was $O(n \log n)$ with $k_1 = 2$.
\end{itemize}
\begin{tabular}{ll}
  Role & Dates \\
  Engineer & 2024--2026 \\
\end{tabular}
\end{document}
`;
  assert.deepEqual(lintTexSource(validTex), []);
});

test('lintTexSource detects unmatched braces', () => {
  const unclosed = '\\section{Experience\n\\textbf{Hello}';
  const diagsUnclosed = lintTexSource(unclosed);
  assert.equal(diagsUnclosed.length, 1);
  assert.equal(diagsUnclosed[0].severity, 'error');
  assert.equal(diagsUnclosed[0].code, 'unmatched-brace');
  assert.equal(diagsUnclosed[0].line, 1);

  const extraClose = '\\textbf{Hello}}';
  const diagsExtra = lintTexSource(extraClose);
  assert.equal(diagsExtra.length, 1);
  assert.equal(diagsExtra[0].severity, 'error');
  assert.equal(diagsExtra[0].code, 'unmatched-brace');
  assert.equal(diagsExtra[0].line, 1);
});

test('lintTexSource detects mismatched and unclosed environments', () => {
  const mismatched = String.raw`\begin{document}
\begin{itemize}
  \item Hello
\end{enumerate}
\end{document}`;
  const diagsMismatch = lintTexSource(mismatched);
  assert.equal(diagsMismatch.some((d) => d.code === 'env-mismatch' && d.line === 4), true);

  const unclosed = String.raw`\begin{document}
\begin{itemize}
  \item Hello
\end{document}`;
  const diagsUnclosed = lintTexSource(unclosed);
  assert.equal(diagsUnclosed.some((d) => d.code === 'env-mismatch'), true);
});

test('lintTexSource warns on unescaped &, #, _, and unclosed $ in document body', () => {
  const tex = String.raw`\begin{document}
Worked on R&D tools for C# and user_id metrics.
Inline math $x + y is unclosed.
\end{document}`;
  const diags = lintTexSource(tex);
  assert.equal(diags.some((d) => d.code === 'unescaped-char' && d.line === 2 && d.message.includes("'&'")), true);
  assert.equal(diags.some((d) => d.code === 'unescaped-char' && d.line === 2 && d.message.includes("'#'")), true);
  assert.equal(diags.some((d) => d.code === 'unescaped-char' && d.line === 2 && d.message.includes("'_'")), true);
  assert.equal(diags.some((d) => d.code === 'unclosed-math' && d.line === 3), true);
});

test('extractCustomMacros parses newcommand/renewcommand with arg counts and cursor offsets', () => {
  const tex = String.raw`
% \newcommand{\ignoredMacro}{noop}
\newcommand{\resumeSubheading}[4]{#1 #2 #3 #4}
\renewcommand*{\tightList}{\itemsep0em}
\providecommand\badge[1]{\textbf{#1}}
`;
  const macros = extractCustomMacros(tex);
  assert.deepEqual(macros, [
    {
      label: '\\resumeSubheading',
      insertText: '\\resumeSubheading{}{}{}{}',
      cursorOffset: 18,
      detail: 'Custom macro (4 args)',
      kind: 'macro',
    },
    {
      label: '\\tightList',
      insertText: '\\tightList',
      cursorOffset: 10,
      detail: 'Custom macro',
      kind: 'macro',
    },
    {
      label: '\\badge',
      insertText: '\\badge{}',
      cursorOffset: 7,
      detail: 'Custom macro (1 arg)',
      kind: 'macro',
    },
  ]);
});

test('getTexSuggestions completes custom macros first and built-in commands', () => {
  const tex = '\\newcommand{\\resumeItem}[1]{\\item #1}\n\\res';
  const res = getTexSuggestions(tex, tex.length);
  assert.ok(res);
  assert.equal(res.trigger, 'command');
  assert.equal(res.replaceStart, tex.lastIndexOf('\\res'));
  assert.equal(res.replaceEnd, tex.length);
  assert.equal(res.items[0].label, '\\resumeItem');
  assert.equal(res.items[0].insertText, '\\resumeItem{}');
  assert.equal(res.items[0].cursorOffset, '\\resumeItem{'.length);

  const builtInText = '\\textb';
  const builtIn = getTexSuggestions(builtInText, builtInText.length);
  assert.ok(builtIn);
  assert.equal(builtIn.items[0].label, '\\textbf');
});

test('getTexSuggestions completes \\begin{ environments with and without trailing }', () => {
  const noClosing = '\\begin{item';
  const resNoClose = getTexSuggestions(noClosing, noClosing.length);
  assert.ok(resNoClose);
  assert.equal(resNoClose.trigger, 'environment');
  assert.equal(resNoClose.items[0].label, 'itemize');
  assert.equal(resNoClose.items[0].insertText, 'itemize}\n  \n\\end{itemize}');
  assert.equal(resNoClose.items[0].cursorOffset, 'itemize}\n  '.length);

  const withClosing = '\\begin{item}';
  const resWithClose = getTexSuggestions(withClosing, withClosing.length - 1);
  assert.ok(resWithClose);
  assert.equal(resWithClose.items[0].insertText, 'itemize');
  assert.equal(resWithClose.items[0].cursorOffset, 'itemize'.length);
});

test('getTexSuggestions suppresses inside comments, double-backslash, and bare backslash unless explicit', () => {
  const inComment = '% \\textb';
  assert.equal(getTexSuggestions(inComment, inComment.length), null);

  const afterLineBreak = 'Line one\\\\textb';
  assert.equal(getTexSuggestions(afterLineBreak, afterLineBreak.length), null);

  const bareSlash = '\\';
  assert.equal(getTexSuggestions(bareSlash, bareSlash.length, { explicit: false }), null);
  const explicit = getTexSuggestions(bareSlash, bareSlash.length, { explicit: true });
  assert.ok(explicit);
  assert.ok(explicit.items.length > 0);
});

test('highlightTexLines escapes HTML, emits token spans, severity attrs, and preserves trailing newline height', () => {
  const tex = '\\begin{itemize}\n  \\item <script> & $x^2$ % note\n';
  const severities = new Map([[2, 'warning']]);
  const html = highlightTexLines(tex, severities);

  assert.match(html, /^<span class="tex-line">/);
  assert.match(html, /<span class="tex-tok-cmd">\\begin<\/span><span class="tex-tok-brace">\{<\/span><span class="tex-tok-env">itemize<\/span><span class="tex-tok-brace">\}<\/span>/);
  assert.match(html, /<span class="tex-line" data-severity="warning">/);
  assert.match(html, /&lt;script&gt; &amp;/);
  assert.match(html, /<span class="tex-tok-math">\$x\^2\$<\/span>/);
  assert.match(html, /<span class="tex-tok-comment">% note<\/span>/);
  assert.match(html, /<span class="tex-line"> <\/span>$/);
});
