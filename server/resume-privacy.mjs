import { stripLatexComments } from './latex-comments.mjs';

const HEADER_END = /\\(?:section|subsection|chapter|paragraph)\*?(?=\s*[{[])|\\begin\s*\{\s*(?:rSection|resumeSection|itemize|enumerate|description)\s*\}/;
const CONTACT_COMMANDS = /\\(author|name|firstname|lastname|familyname|givenname|address|email|mail|phone|mobile|social|homepage|photo|portfolio)(?![A-Za-z@])\s*(?:\[[^\]]*\]\s*)*\{/gi;
const CONTACT_DEFINITIONS = /\\(?:newcommand|renewcommand|providecommand)\*?\s*\{\s*\\(?:candidate(?:name|email|phone|address|website)|(?:my|full|resume)name|my(?:email|phone|address|website))\s*\}\s*\{/gi;
const PDF_AUTHOR = /\bpdfauthor\s*=\s*\{/gi;
const EMAIL = /(?<![\p{L}\p{N}._%+@-])(?:[\p{L}\p{N}._%+&'-]|\\[_%&])+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
const PHONE = /(?<![\p{L}\p{N}])(?:\+\d(?:[ .()-]*\d){6,14}|\(\d{2,4}\)[ .-]*\d{3,4}[ .-]*\d{3,4}|\d{3}[ .-]\d{3}[ .-]\d{4})(?![\p{L}\p{N}])/gu;
const PROFILE = /(?:https?:\/\/)?(?:www\.)?(?:linkedin\.com\/(?:in|pub)\/[\p{L}\p{N}._%/-]+|github\.com\/[\p{L}\p{N}._-]+\/?(?![\p{L}\p{N}._/-]))/giu;
const CONTACT_URL = /(?:https?:\/\/|www\.)[^\s{}<>\\|]+|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}\/[^\s{}<>\\|]+/giu;
const STREET_ADDRESS = /\b\d{1,6}\s+(?:[\p{L}\p{N}.'’-]+\s+){1,5}(?:street|st\.?|avenue|ave\.?|road|rd\.?|drive|dr\.?|lane|ln\.?|boulevard|blvd\.?|court|ct\.?|way)\b/giu;
const HEADER_MARKER = 'PBPRIVATEHEADEREND';
const REFERENCES_MARKER = 'PBPRIVATEREFERENCESEND';

function escapeRegExp(value) {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

function groupAt(source, opening) {
  if (source[opening] !== '{') return null;
  let depth = 1;
  for (let i = opening + 1; i < source.length; i += 1) {
    if (source[i] === '\\') i += 1;
    else if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) {
      return { start: opening + 1, end: i, value: source.slice(opening + 1, i) };
    }
  }
  return null;
}

function contactValues(source) {
  const values = [];
  const structure = stripLatexComments(source, { maskLiterals: true });
  const readValue = (opening) => {
    const span = groupAt(structure, opening);
    return span ? { ...span, value: source.slice(span.start, span.end) } : null;
  };
  for (const pattern of [CONTACT_COMMANDS, CONTACT_DEFINITIONS, PDF_AUTHOR]) {
    for (const match of structure.matchAll(pattern)) {
      const opening = match.index + match[0].length - 1;
      const group = readValue(opening);
      if (!group) continue;
      const kind = match[1]?.toLowerCase();
      const primary = { ...group, kind };
      values.push(primary);
      const limit = kind === 'address' ? 2 : kind === 'name' ? 1 : 0;
      let previous = group;
      for (let index = 0; index < limit; index += 1) {
        const nextOpening = previous.end + 1 + structure.slice(previous.end + 1).match(/^\s*/)[0].length;
        const next = readValue(nextOpening);
        if (!next) break;
        if (kind === 'name') primary.fullName = group.value + ' ' + next.value;
        values.push({ ...next, kind: kind === 'name' ? 'surname' : kind });
        previous = next;
      }
    }
  }
  return values.sort((a, b) => a.start - b.start);
}

function headerRange(source) {
  const structure = stripLatexComments(source, { maskLiterals: true });
  const begin = /\\begin\s*\{\s*document\s*\}/.exec(structure);
  if (!begin) return null;
  const start = begin.index + begin[0].length;
  const body = structure.slice(start);
  const firstHeading = HEADER_END.exec(body);
  let length = firstHeading?.index;
  if (firstHeading && !body.slice(0, firstHeading.index).trim() && /^\\(?:section|paragraph)/.test(firstHeading[0])) {
    // Some templates use an unnumbered initial heading for the candidate name.
    // A contact line before the next section identifies this as a header.
    const following = body.slice(firstHeading.index + firstHeading[0].length);
    const next = HEADER_END.exec(following);
    if (next) {
      const firstBlock = following.slice(0, next.index);
      const hasContact = [...firstBlock.matchAll(EMAIL)].length > 0 || [...firstBlock.matchAll(PHONE)].length > 0;
      if (hasContact && !/\\(?:item|resumeItem)\b/.test(firstBlock)) {
        length = firstHeading.index + firstHeading[0].length + next.index;
      }
    }
  }
  if (length === undefined) {
    const center = /^\s*\\begin\s*\{\s*center\s*\}[\s\S]*?\\end\s*\{\s*center\s*\}/.exec(body);
    const leadingSpace = body.match(/^\s*/)[0].length;
    const lineEnd = body.indexOf('\n', leadingSpace);
    const endDocument = body.search(/\\end\s*\{\s*document\s*\}/);
    length = center?.[0].length ?? (lineEnd < 0 ? body.length : lineEnd);
    if (endDocument >= 0) length = Math.min(length, endDocument);
  }
  const end = start + length;
  return { start, end, value: source.slice(start, end) };
}

function plainLatexText(value) {
  return value
    .replace(/\\begin\s*\{[^}]*\}|\\end\s*\{[^}]*\}/g, '')
    .replace(/\\([%_#&$])/g, '$1')
    .replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function privateReferenceSections(source) {
  const structure = stripLatexComments(source, { maskLiterals: true });
  const headings = [...structure.matchAll(/\\section\*?\s*\{([^{}]+)\}/g)];
  const docEnd = structure.search(/\\end\s*\{\s*document\s*\}/);
  return headings.flatMap((match, index) => {
    if (!/^(?:(?:professional\s+)?references?|referees)$/i.test(plainLatexText(match[1]))) return [];
    return [{
      start: match.index + match[0].length,
      end: headings[index + 1]?.index ?? (docEnd < 0 ? source.length : docEnd),
      replacement: '\n' + REFERENCES_MARKER + '\n',
    }];
  });
}

function headerName(value) {
  for (const line of value.split(/\n|\\\\|\\par\b/)) {
    const text = plainLatexText(line);
    if (!text || /^(?:résumé|resume|cv|curriculum vitae|contact(?: details)?|personal details)$/i.test(text)) continue;
    const name = text.replace(/\s+-\s+.*$/, '');
    // Most named headers are two to five words. A non-Latin, unspaced name
    // is also usable when it is the first visible text in the header.
    if (/^[\p{L}\p{M}.'’\-]+(?: [\p{L}\p{M}.'’\-]+){1,4}$/u.test(name) ||
        /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]{2,8}$/u.test(name)) return name;
    break;
  }
  return '';
}

/**
 * Create one projection per request. Private values stay in memory and the
 * tokens are stable within this projection. The contact header marker is
 * never an editable value; the original header stays in the local document.
 */
export function createResumePrivacy(...latexSources) {
  const values = new Map();
  const needles = new Set();
  const documents = [];
  let compiledNeedles;

  const mask = (value) => {
    if (!values.has(value)) values.set(value, 'PBPRIVATE' + (values.size + 1) + 'END');
    return values.get(value);
  };

  const remember = (value) => {
    if (value && value.length < 500) needles.add(value);
  };
  const rememberName = (value) => {
    remember(value);
    if (/\s/.test(value)) {
      for (const separator of ['-', '_', '\\_', '%20']) remember(value.replace(/\s+/g, separator));
    }
  };

  for (const source of latexSources) {
    if (!source) continue;
    const clean = stripLatexComments(source);
    const header = headerRange(clean);
    const fields = contactValues(clean);
    documents.push({ source, clean, header, fields });
    if (header) {
      rememberName(headerName(header.value));
      const plain = plainLatexText(header.value);
      for (const pattern of [EMAIL, PHONE, PROFILE, CONTACT_URL, STREET_ADDRESS]) {
        for (const match of plain.matchAll(pattern)) remember(match[0].replace(/[.,;]+$/, ''));
      }
    }
    for (const { kind, value, fullName } of fields) {
      if (kind === 'firstname' || kind === 'lastname' || kind === 'givenname' || kind === 'familyname' || kind === 'surname') continue;
      remember(plainLatexText(fullName || value));
      if (kind === 'author' || kind === 'name') rememberName(plainLatexText(fullName || headerName(value)));
    }
    const given = fields.find(({ kind }) => kind === 'firstname' || kind === 'givenname');
    const family = fields.find(({ kind }) => kind === 'lastname' || kind === 'familyname');
    if (given && family) rememberName(plainLatexText(given.value + ' ' + family.value));
  }

  if (needles.size) {
    const alternatives = [...needles]
      .sort((a, b) => b.length - a.length)
      .map((value) => value.split(/\s+/).map(escapeRegExp).join('\\s+'));
    compiledNeedles = new RegExp('(?<![\\p{L}\\p{N}])(?:' + alternatives.join('|') + ')(?![\\p{L}\\p{N}])', 'giu');
  }

  function sanitizeText(value) {
    let text = String(value ?? '');
    for (const pattern of [EMAIL, PHONE, PROFILE, STREET_ADDRESS]) text = text.replace(pattern, mask);
    if (compiledNeedles) text = text.replace(compiledNeedles, mask);
    return text;
  }

  /** Contains only printable TeX structure and the request's private tokens. */
  function projectDoc({ clean, header, fields }) {
    const replacements = privateReferenceSections(clean);
    if (header?.value.trim()) {
      replacements.push({ ...header, replacement: '\n' + HEADER_MARKER + '\n' });
    }
    for (const field of fields) {
      if (!field.value.trim() || (header && field.start >= header.start && field.start < header.end)) continue;
      replacements.push({ ...field, replacement: mask(field.value) });
    }

    let result = '';
    let copied = 0;
    for (const { start, end, replacement } of replacements.sort((a, b) => a.start - b.start)) {
      if (start < copied) continue;
      result += clean.slice(copied, start) + replacement;
      copied = end;
    }
    return sanitizeText(result + clean.slice(copied));
  }

  const projections = new Map(documents.map((document) => [document.source, projectDoc(document)]));
  return {
    sanitizeText,
    sanitizeLatexFragment: (value) => sanitizeText(stripLatexComments(value)),
    projectLatex(value) {
      const source = String(value ?? '');
      if (projections.has(source)) return projections.get(source);
      const clean = stripLatexComments(source);
      return projectDoc({ clean, header: headerRange(clean), fields: contactValues(clean) });
    },
  };
}
