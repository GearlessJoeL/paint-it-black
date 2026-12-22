const OPAQUE_ENVIRONMENT = /^(?:comment|verbatim\*?|Verbatim|lstlisting|minted)$/;

function endOfLine(source, start) {
  const end = source.indexOf('\n', start);
  return end < 0 ? source.length : end;
}

function endOfEnvironment(source, start, name) {
  const endTags = /\\end\s*\{([^}]+)\}/g;
  endTags.lastIndex = start;
  for (let match; (match = endTags.exec(source));) {
    if (match[1].trim() === name) return endTags.lastIndex;
  }
  return source.length;
}

function endOfFalseConditional(source, start) {
  const switches = /\\(?:[A-Za-z@]+|[^\r\n])|%/g;
  switches.lastIndex = start;
  let depth = 1;
  for (let match; (match = switches.exec(source));) {
    if (match[0] === '%') switches.lastIndex = endOfLine(source, switches.lastIndex);
    if (/^\\if[A-Za-z@]*$/.test(match[0])) depth += 1;
    if (match[0] === '\\fi' && --depth === 0) return switches.lastIndex;
  }
  return source.length;
}

/**
 * Blank comments without moving offsets. Literal percent signs such as \% and
 * percent signs in verbatim content remain visible.
 */
export function stripLatexComments(value, { maskLiterals = false } = {}) {
  const source = String(value ?? '');
  const controls = /\\(?:[A-Za-z@]+\*?|[^\r\n])|%/g;
  const chunks = [];
  let copiedThrough = 0;
  const blank = (start, end) => {
    chunks.push(source.slice(copiedThrough, start), source.slice(start, end).replace(/[^\r\n]/g, ' '));
    copiedThrough = end;
    controls.lastIndex = end;
  };

  for (let match; (match = controls.exec(source));) {
    const token = match[0];
    if (token === '%') {
      blank(match.index, endOfLine(source, controls.lastIndex));
    } else if (token === '\\verb' || token === '\\verb*') {
      const delimiter = source[controls.lastIndex];
      if (delimiter && !/\s/.test(delimiter)) {
        const close = source.indexOf(delimiter, controls.lastIndex + 1);
        const lineEnd = endOfLine(source, controls.lastIndex);
        const end = close < 0 ? lineEnd : Math.min(close + 1, lineEnd);
        if (maskLiterals) blank(match.index, end);
        else controls.lastIndex = end;
      }
    } else if (token === '\\begin') {
      const environment = /^\s*\{\s*([^}]+?)\s*\}/.exec(source.slice(controls.lastIndex));
      if (environment && OPAQUE_ENVIRONMENT.test(environment[1])) {
        const end = endOfEnvironment(source, controls.lastIndex + environment[0].length, environment[1]);
        if (environment[1] === 'comment' || maskLiterals) blank(match.index, end);
        else controls.lastIndex = end;
      }
    } else if (token === '\\iffalse') {
      blank(match.index, endOfFalseConditional(source, controls.lastIndex));
    }
  }

  chunks.push(source.slice(copiedThrough));
  return chunks.join('');
}
