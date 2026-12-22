/**
 * Find the matching closing brace `}` index for an opening `{` at `openIdx`,
 * skipping escaped braces (`\{`, `\}`) and `%` line comments.
 */
export function findMatchingBrace(text, openIdx) {
  if (text[openIdx] !== '{') return -1;
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1; // skip escaped char
      continue;
    }
    if (ch === '%') {
      const nl = text.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function macroKind(body, count) {
  // Each argument must appear exactly once. Optional, hidden, repeated and
  // conditional content is not a safe place for a plain-text substitution.
  const fields = body.match(/#\d/g) || [];
  if (fields.length !== count || fields.sort().some((field, index) => field !== '#' + (index + 1)) ||
      /\\(?:if\w*|def|newcommand|renewcommand|href|url|phantom|label|footnote)\b/.test(body)) return null;
  const styled = /\\(?:textbf|textsc|bfseries|scshape|MakeUppercase|large|Large|LARGE)\b/.test(body);
  const block = /\\(?:(?:par|addvspace|vspace|hfill)\b|begin\s*\{tabular\*?\})/.test(body);
  if (count === 1) {
    if (/\\(?:item|resumeItem)\b\s*\{?\s*#1/.test(body) ||
        (/\\hangindent\b/.test(body) && /\\(?:textbullet|bullet|textemdash|textendash)\b/.test(body))) return 'bullet';
    if (/\\section\*?\s*\{/.test(body) || (styled && block)) return 'section';
  }
  if (count >= 2 && styled && block) return 'role';
  return null;
}

function declaredMacros(preamble) {
  const definitions = /(?<!\\)\\(?:re)?newcommand\*?\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))\s*\[([1-4])\]\s*\{/g;
  const macros = new Map();
  for (let match; (match = definitions.exec(preamble));) {
    const name = match[1] || match[2];
    const start = definitions.lastIndex;
    const end = findMatchingBrace(preamble, start - 1);
    if (end === -1) break;
    definitions.lastIndex = end + 1;
    // Keep explicit parsers for known template commands authoritative.
    if (/^(?:section|subsection|subsubsection|rSection|resumeSection|resumeSubheading(?:Large)?|resumeProjectHeading|resumeItem|item)$/.test(name)) continue;
    const count = Number(match[3]);
    const kind = macroKind(preamble.slice(start, end), count);
    if (kind) macros.set(name, { kind, count });
    else macros.delete(name);
  }
  return macros;
}

function argumentsAt(visible, offset, count, limit) {
  const fields = [];
  for (let i = 0; i < count; i += 1) {
    while (offset < limit && /\s/.test(visible[offset])) offset += 1;
    const end = findMatchingBrace(visible, offset);
    if (end === -1 || end >= limit) return null;
    fields.push({ start: offset + 1, end, value: visible.slice(offset + 1, end).trim() });
    offset = end + 1;
  }
  return fields;
}

// The input is comment- and literal-masked TeX with original source offsets.
// Recognize standalone uses, never a call inside another command's arguments.
export function templateCommands(visible) {
  const result = { sections: [], roles: [], bullets: [] };
  const document = /\\begin\s*\{document\}/.exec(visible);
  if (!document) return result;
  const macros = declaredMacros(visible.slice(0, document.index));
  if (!macros.size) return result;
  const start = document.index + document[0].length;
  const endOffset = visible.slice(start).search(/\\end\s*\{document\}/);
  const end = endOffset === -1 ? visible.length : start + endOffset;
  const tokens = /\\(?:(begin|end)\s*\{\s*([\w*]+)\s*\}|([A-Za-z@]+)|.)|[{}]/gs;
  const stack = [];
  let groups = 0;
  tokens.lastIndex = start;
  for (let token; (token = tokens.exec(visible)) && token.index < end;) {
    const [word, edge, environment, name] = token;
    if (word === '{') groups += 1;
    if (word === '}') groups -= 1;
    if (groups || word === '}') continue;
    if (edge === 'begin') {
      stack.push({ environment, firstSection: result.sections.length });
      continue;
    }
    if (edge === 'end') {
      const scope = stack.pop();
      if (scope?.environment !== environment) return { sections: [], roles: [], bullets: [] };
      for (const section of result.sections.slice(scope.firstSection)) section.scopeEnd = Math.min(section.scopeEnd, token.index);
      continue;
    }
    const macro = macros.get(name);
    if (!macro || stack.some(({ environment }) =>
      environment !== 'minipage' && !(macro.kind === 'bullet' && ['itemize', 'enumerate'].includes(environment)))) continue;
    if (visible.slice(visible.lastIndexOf('\n', token.index - 1) + 1, token.index).trim()) continue;
    const fields = argumentsAt(visible, tokens.lastIndex, macro.count, end);
    if (!fields) continue;
    const after = fields.at(-1).end + 1;
    if (macro.kind !== 'section' && !/^[ \t]*(?:\r?\n|$)/.test(visible.slice(after))) continue;
    tokens.lastIndex = after;
    const first = fields[0];
    if (macro.kind === 'section') {
      result.sections.push({ command: name, headerStart: token.index, title: first.value, titleStart: first.start, titleEnd: first.end,
        bodyStart: after, scopeEnd: end });
    } else if (macro.kind === 'bullet') {
      result.bullets.push({ itemStart: token.index, itemEnd: after, start: first.start, end: first.end, customBullet: true });
    } else {
      // Keep the original heading together. Its arguments can contain the job,
      // employer and location in any order, so do not guess the organization.
      const args = fields.map(({ value }) => value);
      const dated = args.some((value) => /\b(?:19|20)\d{2}\b/.test(value));
      result.roles.push({ command: name, start: token.index, end: after, args: dated ? args : [] });
    }
  }
  return groups || stack.length ? { sections: [], roles: [], bullets: [] } : result;
}
