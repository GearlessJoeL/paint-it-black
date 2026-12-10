const MAX_DIAGNOSTICS = 24;
const MAX_SUGGESTIONS = 10;

const VERBATIM_ENVS = new Set(['verbatim', 'verbatim*', 'lstlisting', 'minted', 'comment']);
const ALIGNMENT_ENVS = new Set([
  'tabular',
  'tabular*',
  'tabularx',
  'longtable',
  'array',
  'align',
  'align*',
  'matrix',
  'pmatrix',
  'bmatrix',
  'cases',
]);
const MATH_ENVS = new Set([
  'math',
  'displaymath',
  'equation',
  'equation*',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
]);
const RAW_ARG_COMMANDS = new Set(['url', 'label', 'ref', 'eqref', 'pageref', 'cite', 'hyperref']);
const BUILTIN_ENVS = [
  'itemize',
  'enumerate',
  'description',
  'tabular',
  'tabular*',
  'tabularx',
  'center',
  'flushleft',
  'flushright',
  'minipage',
  'document',
];

function cmdItem(label, insertText, detail, cursorOffset = insertText.length) {
  return { label, insertText, cursorOffset, detail, kind: 'command' };
}

const BUILTIN_COMMANDS = [
  cmdItem('\\textbf', '\\textbf{}', 'Bold text', 8),
  cmdItem('\\textit', '\\textit{}', 'Italic text', 8),
  cmdItem('\\emph', '\\emph{}', 'Emphasized text', 6),
  cmdItem('\\underline', '\\underline{}', 'Underlined text', 11),
  cmdItem('\\textsc', '\\textsc{}', 'Small caps', 8),
  cmdItem('\\texttt', '\\texttt{}', 'Monospace text', 8),
  cmdItem('\\section', '\\section{}', 'Section heading', 9),
  cmdItem('\\section*', '\\section*{}', 'Unnumbered section', 10),
  cmdItem('\\subsection', '\\subsection{}', 'Subsection heading', 12),
  cmdItem('\\item', '\\item ', 'List item', 6),
  cmdItem('\\begin', '\\begin{}', 'Begin environment', 7),
  cmdItem('\\end', '\\end{}', 'End environment', 5),
  cmdItem('\\href', '\\href{}{}', 'Hyperlink (URL, text)', 6),
  cmdItem('\\url', '\\url{}', 'Formatted URL', 5),
  cmdItem('\\hfill', '\\hfill', 'Horizontal fill'),
  cmdItem('\\vspace', '\\vspace{}', 'Vertical space', 8),
  cmdItem('\\hspace', '\\hspace{}', 'Horizontal space', 8),
  cmdItem('\\noindent', '\\noindent', 'Suppress indentation'),
  cmdItem('\\newline', '\\newline', 'Line break'),
  cmdItem('\\small', '\\small', 'Small font size'),
  cmdItem('\\normalsize', '\\normalsize', 'Normal font size'),
  cmdItem('\\large', '\\large', 'Large font size'),
  cmdItem('\\Large', '\\Large', 'Larger font size'),
  cmdItem('\\bfseries', '\\bfseries', 'Bold font series'),
  cmdItem('\\centering', '\\centering', 'Center alignment'),
  cmdItem('\\raggedright', '\\raggedright', 'Left-aligned text'),
  cmdItem('\\textcolor', '\\textcolor{}{}', 'Colored text', 11),
  cmdItem('\\color', '\\color{}', 'Set text color', 7),
  cmdItem('\\setlength', '\\setlength{}{}', 'Set length', 11),
  cmdItem('\\newcommand', '\\newcommand{}{}', 'Define command', 12),
  cmdItem('\\renewcommand', '\\renewcommand{}{}', 'Redefine command', 14),
  cmdItem('\\usepackage', '\\usepackage{}', 'Load package', 12),
  cmdItem('\\textbullet', '\\textbullet', 'Bullet symbol'),
  cmdItem('\\textbar', '\\textbar', 'Vertical bar'),
  cmdItem('\\textendash', '\\textendash', 'En-dash (–)'),
  cmdItem('\\textemdash', '\\textemdash', 'Em-dash (—)'),
  cmdItem('\\%', '\\%', 'Literal percent'),
  cmdItem('\\&', '\\&', 'Literal ampersand'),
  cmdItem('\\_', '\\_', 'Literal underscore'),
  cmdItem('\\#', '\\#', 'Literal hash'),
  cmdItem('\\$', '\\$', 'Literal dollar sign'),
];

export function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function isEscaped(line, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findUnescapedCommentStart(line) {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '%' && !isEscaped(line, i)) {
      return i;
    }
  }
  return -1;
}

function findClosingDollarOnLine(line, startIndex) {
  const isDouble = line[startIndex + 1] === '$';
  let i = startIndex + (isDouble ? 2 : 1);
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2;
      continue;
    }
    if (line[i] === '%') {
      return -1;
    }
    if (line[i] === '$') {
      if (isDouble) {
        if (line[i + 1] === '$') return i + 2;
      } else if (line[i + 1] !== '$') {
        return i + 1;
      }
    }
    i += 1;
  }
  return -1;
}

function highlightLineTokens(line) {
  let html = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (ch === '%') {
      html += `<span class="tex-tok-comment">${escapeHtml(line.slice(i))}</span>`;
      break;
    }

    if (ch === '\\') {
      const envMatch = line.slice(i).match(/^\\(begin|end)\{([A-Za-z0-9*]+)\}/);
      if (envMatch) {
        html += `<span class="tex-tok-cmd">\\${envMatch[1]}</span>`;
        html += '<span class="tex-tok-brace">{</span>';
        html += `<span class="tex-tok-env">${escapeHtml(envMatch[2])}</span>`;
        html += '<span class="tex-tok-brace">}</span>';
        i += envMatch[0].length;
        continue;
      }

      const cmdMatch = line.slice(i).match(/^(?:\\[A-Za-z@]+\*?|\\[^A-Za-z\s])/);
      if (cmdMatch) {
        html += `<span class="tex-tok-cmd">${escapeHtml(cmdMatch[0])}</span>`;
        i += cmdMatch[0].length;
        continue;
      }

      html += '\\';
      i += 1;
      continue;
    }

    if (ch === '$') {
      const closeIdx = findClosingDollarOnLine(line, i);
      if (closeIdx !== -1) {
        html += `<span class="tex-tok-math">${escapeHtml(line.slice(i, closeIdx))}</span>`;
        i = closeIdx;
        continue;
      }
      html += '$';
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '}') {
      html += `<span class="tex-tok-brace">${ch}</span>`;
      i += 1;
      continue;
    }

    if (ch === '[' || ch === ']') {
      html += `<span class="tex-tok-bracket">${ch}</span>`;
      i += 1;
      continue;
    }

    let end = i + 1;
    while (end < line.length) {
      const next = line[end];
      if (next === '\\' || next === '%' || next === '$' || next === '{' || next === '}' || next === '[' || next === ']') {
        break;
      }
      end += 1;
    }
    html += escapeHtml(line.slice(i, end));
    i = end;
  }

  return html;
}

export function highlightTexLines(source, lineSeverities = new Map()) {
  const normalized = String(source ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  return lines
    .map((line, index) => {
      const lineNumber = index + 1;
      const severity = lineSeverities?.get?.(lineNumber);
      const attr = severity === 'error' || severity === 'warning' ? ` data-severity="${severity}"` : '';
      const content = line === '' && index === lines.length - 1 && lines.length > 1
        ? ' '
        : highlightLineTokens(line);
      return `<span class="tex-line"${attr}>${content}</span>`;
    })
    .join('\n');
}

export function lintTexSource(source) {
  const normalized = String(source ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const diagnostics = [];
  const pushDiag = (entry) => {
    if (diagnostics.length < MAX_DIAGNOSTICS) {
      diagnostics.push(entry);
    }
  };

  const hasBeginDocument = lines.some((line) => {
    const commentStart = findUnescapedCommentStart(line);
    const code = commentStart === -1 ? line : line.slice(0, commentStart);
    return /\\begin\{document\}/.test(code);
  });

  const braceStack = [];
  const envStack = [];
  let verbatimEnv = null;
  let inDocumentBody = !hasBeginDocument;
  let inDisplayMath = false;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineNum = lineIdx + 1;
    const rawLine = lines[lineIdx];
    const commentStart = findUnescapedCommentStart(rawLine);
    const line = commentStart === -1 ? rawLine : rawLine.slice(0, commentStart);

    if (verbatimEnv) {
      const endRe = new RegExp(`\\\\end\\{${verbatimEnv.replace('*', '\\*')}\\}`);
      if (endRe.test(line)) {
        verbatimEnv = null;
      }
      continue;
    }

    const isMacroDefLine = /^\s*\\(?:(?:re|provide)?newcommand\*?|DeclareRobustCommand\*?|def)\b/.test(line);
    const isPreambleDirectiveLine = /^\s*\\(?:documentclass|usepackage|RequirePackage|usetikzlibrary|hypersetup)\b/.test(line);

    let inInlineMath = false;
    let unclosedDollarCount = 0;
    let lastDollarCol = 1;
    let skipRawArgDepth = 0;
    let pendingRawBrace = false;

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];

      if (ch === '\\') {
        const beginMatch = line.slice(i).match(/^\\begin\{([A-Za-z0-9*]+)\}/);
        if (beginMatch) {
          const envName = beginMatch[1];
          if (VERBATIM_ENVS.has(envName)) {
            verbatimEnv = envName;
            i += beginMatch[0].length - 1;
            break;
          }
          if (envName === 'document') {
            inDocumentBody = true;
          }
          envStack.push({ name: envName, line: lineNum, column: i + 1 });
          i += beginMatch[0].length - 1;
          continue;
        }

        const endMatch = line.slice(i).match(/^\\end\{([A-Za-z0-9*]+)\}/);
        if (endMatch) {
          const envName = endMatch[1];
          if (envName === 'document') {
            inDocumentBody = false;
          }
          if (envStack.length === 0) {
            pushDiag({
              line: lineNum,
              column: i + 1,
              message: `Unexpected '\\end{${envName}}' with no matching '\\begin{${envName}}'.`,
              severity: 'error',
              code: 'env-mismatch',
            });
          } else if (envStack[envStack.length - 1].name === envName) {
            envStack.pop();
          } else {
            const matchIdx = envStack.findLastIndex((entry) => entry.name === envName);
            const expected = envStack[envStack.length - 1].name;
            pushDiag({
              line: lineNum,
              column: i + 1,
              message: `Mismatched '\\end{${envName}}' (expected '\\end{${expected}}').`,
              severity: 'error',
              code: 'env-mismatch',
            });
            if (matchIdx !== -1) {
              envStack.length = matchIdx;
            }
          }
          i += endMatch[0].length - 1;
          continue;
        }

        if (line.slice(i, i + 2) === '\\[') {
          inDisplayMath = true;
          i += 1;
          continue;
        }
        if (line.slice(i, i + 2) === '\\]') {
          inDisplayMath = false;
          i += 1;
          continue;
        }

        const cmdMatch = line.slice(i).match(/^\\([A-Za-z@]+\*?)/);
        if (cmdMatch) {
          const cmdName = cmdMatch[1];
          if (cmdName === 'href' || RAW_ARG_COMMANDS.has(cmdName)) {
            pendingRawBrace = true;
          }
          i += cmdMatch[0].length - 1;
          continue;
        }

        // Escaped single character (\%, \&, \_, \#, \$, \\, etc.)
        if (i + 1 < line.length) {
          i += 1;
        }
        continue;
      }

      if (ch === '{') {
        braceStack.push({ line: lineNum, column: i + 1 });
        if (pendingRawBrace) {
          pendingRawBrace = false;
          skipRawArgDepth = 1;
        } else if (skipRawArgDepth > 0) {
          skipRawArgDepth += 1;
        }
        continue;
      }

      if (ch === '}') {
        if (braceStack.length === 0) {
          pushDiag({
            line: lineNum,
            column: i + 1,
            message: "Unexpected '}' with no matching '{'.",
            severity: 'error',
            code: 'unmatched-brace',
          });
        } else {
          braceStack.pop();
        }
        if (skipRawArgDepth > 0) {
          skipRawArgDepth -= 1;
        }
        continue;
      }

      if (ch !== ' ' && ch !== '\t' && pendingRawBrace && ch !== '[') {
        pendingRawBrace = false;
      }

      if (ch === '$') {
        if (line[i + 1] === '$') {
          inDisplayMath = !inDisplayMath;
          i += 1;
        } else {
          inInlineMath = !inInlineMath;
          unclosedDollarCount += 1;
          lastDollarCol = i + 1;
        }
        continue;
      }

      const inMathEnv = envStack.some((entry) => MATH_ENVS.has(entry.name));
      const inAlignmentEnv = envStack.some((entry) => ALIGNMENT_ENVS.has(entry.name));
      const checkSpecialChars =
        inDocumentBody &&
        !isMacroDefLine &&
        !isPreambleDirectiveLine &&
        !inInlineMath &&
        !inDisplayMath &&
        !inMathEnv &&
        skipRawArgDepth === 0;

      if (checkSpecialChars) {
        if (ch === '&' && !inAlignmentEnv) {
          pushDiag({
            line: lineNum,
            column: i + 1,
            message: "Unescaped '&' in text (use '\\&').",
            severity: 'warning',
            code: 'unescaped-char',
          });
        } else if (ch === '#') {
          pushDiag({
            line: lineNum,
            column: i + 1,
            message: "Unescaped '#' in text (use '\\#').",
            severity: 'warning',
            code: 'unescaped-char',
          });
        } else if (ch === '_') {
          pushDiag({
            line: lineNum,
            column: i + 1,
            message: "Unescaped '_' in text (use '\\_').",
            severity: 'warning',
            code: 'unescaped-char',
          });
        }
      }
    }

    if (inDocumentBody && !isMacroDefLine && unclosedDollarCount % 2 === 1) {
      pushDiag({
        line: lineNum,
        column: lastDollarCol,
        message: "Unclosed inline math '$'.",
        severity: 'warning',
        code: 'unclosed-math',
      });
    }
  }

  for (const unclosed of braceStack) {
    pushDiag({
      line: unclosed.line,
      column: unclosed.column,
      message: "Unclosed '{'.",
      severity: 'error',
      code: 'unmatched-brace',
    });
  }

  for (const unclosedEnv of envStack) {
    pushDiag({
      line: unclosedEnv.line,
      column: unclosedEnv.column,
      message: `Unclosed '\\begin{${unclosedEnv.name}}'.`,
      severity: 'error',
      code: 'env-unclosed',
    });
  }

  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);
  return diagnostics.slice(0, MAX_DIAGNOSTICS);
}

export function extractCustomMacros(source) {
  const normalized = String(source ?? '').replace(/\r\n?/g, '\n');
  const uncommented = normalized
    .split('\n')
    .map((line) => {
      const commentStart = findUnescapedCommentStart(line);
      return commentStart === -1 ? line : line.slice(0, commentStart);
    })
    .join('\n');

  const seen = new Set();
  const macros = [];
  const pattern = /\\(?:(?:new|renew|provide)command|DeclareRobustCommand)\*?\s*(?:\{\s*(\\[A-Za-z@]+)\s*\}|(\\[A-Za-z@]+))\s*(?:\[(\d+)\])?/g;

  for (const match of uncommented.matchAll(pattern)) {
    const name = match[1] || match[2];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const nargs = match[3] ? Number(match[3]) : 0;
    const insertText = nargs > 0 ? `${name}${'{}'.repeat(nargs)}` : name;
    const cursorOffset = nargs > 0 ? name.length + 1 : name.length;
    const detail = nargs > 0
      ? `Custom macro (${nargs} ${nargs === 1 ? 'arg' : 'args'})`
      : 'Custom macro';
    macros.push({ label: name, insertText, cursorOffset, detail, kind: 'macro' });
  }

  return macros;
}

export function getTexSuggestions(source, cursorIndex, { explicit = false } = {}) {
  const text = String(source ?? '');
  if (typeof cursorIndex !== 'number' || cursorIndex < 0 || cursorIndex > text.length) {
    return null;
  }

  const lineStart = text.lastIndexOf('\n', cursorIndex - 1) + 1;
  const lineBeforeCursor = text.slice(lineStart, cursorIndex);

  if (findUnescapedCommentStart(lineBeforeCursor) !== -1) {
    return null;
  }

  const envMatch = lineBeforeCursor.match(/\\begin\{([A-Za-z0-9*]*)$/);
  if (envMatch) {
    const prefix = envMatch[1];
    const query = prefix.toLowerCase();
    const docEnvs = [];
    const seenEnvs = new Set();

    for (const match of text.matchAll(/\\begin\{([A-Za-z0-9*]+)\}/g)) {
      const matchStart = match.index;
      const matchEnd = matchStart + match[0].length;
      if (cursorIndex > matchStart && cursorIndex < matchEnd) continue;
      const name = match[1];
      if (!seenEnvs.has(name)) {
        seenEnvs.add(name);
        docEnvs.push(name);
      }
    }
    for (const name of BUILTIN_ENVS) {
      if (!seenEnvs.has(name)) {
        seenEnvs.add(name);
        docEnvs.push(name);
      }
    }

    const startsWith = [];
    const includes = [];
    for (const env of docEnvs) {
      const lower = env.toLowerCase();
      if (lower.startsWith(query)) startsWith.push(env);
      else if (query && lower.includes(query)) includes.push(env);
    }

    const hasClosingBrace = text[cursorIndex] === '}';
    const items = [...startsWith, ...includes].slice(0, MAX_SUGGESTIONS).map((env) => ({
      label: env,
      insertText: hasClosingBrace ? env : `${env}}\n  \n\\end{${env}}`,
      cursorOffset: hasClosingBrace ? env.length : env.length + 4,
      detail: 'Environment',
      kind: 'environment',
    }));

    if (items.length === 0) return null;
    return {
      trigger: 'environment',
      replaceStart: cursorIndex - prefix.length,
      replaceEnd: cursorIndex,
      items,
    };
  }

  const cmdMatch = lineBeforeCursor.match(/(\\[A-Za-z@*]*)$/);
  if (!cmdMatch) return null;

  const prefix = cmdMatch[1];
  const cmdStart = lineBeforeCursor.length - prefix.length;
  if (isEscaped(lineBeforeCursor, cmdStart)) {
    return null;
  }
  if (!explicit && prefix.length < 2) {
    return null;
  }

  const seenLabels = new Set();
  const candidates = [];
  for (const item of [...extractCustomMacros(text), ...BUILTIN_COMMANDS]) {
    if (seenLabels.has(item.label)) continue;
    seenLabels.add(item.label);
    candidates.push(item);
  }

  const query = prefix.toLowerCase();
  const startsCustom = [];
  const startsBuiltin = [];
  const includesCustom = [];
  const includesBuiltin = [];

  for (const item of candidates) {
    const lower = item.label.toLowerCase();
    if (lower.startsWith(query)) {
      if (item.kind === 'macro') startsCustom.push(item);
      else startsBuiltin.push(item);
    } else if (lower.includes(query.slice(1))) {
      if (item.kind === 'macro') includesCustom.push(item);
      else includesBuiltin.push(item);
    }
  }

  const items = [...startsCustom, ...startsBuiltin, ...includesCustom, ...includesBuiltin].slice(0, MAX_SUGGESTIONS);
  if (items.length === 0) return null;

  return {
    trigger: 'command',
    replaceStart: cursorIndex - prefix.length,
    replaceEnd: cursorIndex,
    items,
  };
}
