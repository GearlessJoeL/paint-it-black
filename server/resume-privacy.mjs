import { stripLatexComments } from './latex-comments.mjs';
import { templateCommands } from './latex-template-macros.mjs';

const HEADER_END = /\\(?:section|subsection|chapter|paragraph|rSection|resumeSection)\*?(?=\s*[{[])|\\begin\s*\{\s*(?:rSection|resumeSection|itemize|enumerate|description)\s*\}/;
const CONTACT_COMMANDS = /\\(author|name|firstname|lastname|familyname|givenname|address|email|mail|phone|mobile|social|homepage|photo|portfolio)(?![A-Za-z@])\s*(?:\[[^\]]*\]\s*)*\{/gi;
const CONTACT_SECTION = /^contact(?: details| information)?\s*:?$/iu;
const CONTACT_DEFINITIONS = /\\(?:newcommand|renewcommand|providecommand)\*?\s*\{\s*\\(?:candidate(?:name|email|phone|address|website)|(?:my|full|resume)name|my(?:email|phone|address|website))\s*\}\s*\{/gi;
const PDF_AUTHOR = /\bpdfauthor\s*=\s*\{/gi;
const EMAIL = /(?<![\p{L}\p{N}._%+@-])(?:[\p{L}\p{N}._%+&'-]|\\[_%&])+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
const PHONE = /(?<![\p{L}\p{N}])(?:\+\d(?:[ .()-]*\d){6,14}|\(\d{2,4}\)[ .-]*\d{3,4}[ .-]*\d{3,4}|\d{3}[ .-]\d{3}[ .-]\d{4})(?![\p{L}\p{N}])/gu;
// The integration API also receives plain, unformatted phone numbers in free text.
const COMPACT_PHONE = /(?<!\d)\d{10,15}(?!\d)/g;
const PROFILE = /(?:https?:\/\/)?(?:www\.)?(?:linkedin\.com\/(?:in|pub)\/[\p{L}\p{N}._%/-]+|github\.com\/[\p{L}\p{N}._-]+\/?(?![\p{L}\p{N}._/-]))/giu;
const CONTACT_URL = /(?:https?:\/\/|www\.)[^\s{}<>\\|]+|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}\/[^\s{}<>\\|]+/giu;
const STREET_ADDRESS = /\b\d{1,6}\s+(?:[\p{L}\p{N}.'’-]+\s+){1,5}(?:street|st\.?|avenue|ave\.?|road|rd\.?|drive|dr\.?|lane|ln\.?|boulevard|blvd\.?|court|ct\.?|way)\b/giu;
const HEADER_MARKER = 'PBPRIVATEHEADEREND';
const REFERENCES_MARKER = 'PBPRIVATEREFERENCESEND';
// Chinese prose can touch a full name without spaces. Allow the same boundaries
// on its token so slot validation and local restoration see the same matches.
const NAME_WORD_CHAR = String.raw`[[\p{L}\p{N}]--\p{Script=Han}]`;
const PRIVATE_VALUE_TOKEN = new RegExp(boundedValue(String.raw`PBPRIVATE\d+END`, NAME_WORD_CHAR), 'gv');
const REFERENCE_TITLES = new Set([
  'referees', 'referenzen', 'referenze', 'referenties', 'рекомендации', 'рекомендатели', '추천인', '추천서',
]);
const REFERENCE_TITLE_VARIANTS = [
  /^(?:professional\s+)?references?(?:\s+(?:contacts?|available on request|professionnelles?))?$/,
  /^referencias?(?:\s+(?:profesionales?|profissionais?|laborales?|de trabajo))?$/,
  /^(?:职业|職業)?(?:推荐人|推薦人|推荐信|推薦信|参考人|參考人|证明人|證明人|推薦者|照会先|推薦状)$/,
];

export function privateValueTokens(value) {
  return String(value ?? '').match(PRIVATE_VALUE_TOKEN) || [];
}

function boundedValue(pattern, wordChar = String.raw`[\p{L}\p{N}]`) {
  return `(?<!${wordChar})${pattern}(?!${wordChar})`;
}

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

function contactValues(source, structure) {
  const values = [];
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

function headerRange(source, structure, customSections) {
  const begin = /\\begin\s*\{\s*document\s*\}/.exec(structure);
  if (!begin) return null;
  const start = begin.index + begin[0].length;
  const body = structure.slice(start);
  const firstHeading = HEADER_END.exec(body);
  let length = firstHeading?.index;
  const [custom, nextCustom] = customSections;
  const customStart = custom?.headerStart;
  if (customStart !== undefined && customStart - start < (length ?? body.length)) {
    length = customStart - start;
    // A one-argument styled name can look like an inferred heading. Keep it
    // inside the header when its block is the candidate's contact line.
    const next = Math.min(custom.scopeEnd, nextCustom?.headerStart ?? structure.length, start + (firstHeading?.index ?? body.length));
    const block = structure.slice(custom.bodyStart, next);
    const leadsContact = !body.slice(0, length).trim() &&
      (block.match(EMAIL) || block.match(PHONE) || CONTACT_SECTION.test(nextCustom?.title));
    if (!isReferenceSectionTitle(custom.title) && (leadsContact || /name/i.test(custom.command))) length = next - start;
  } else if (firstHeading && !body.slice(0, firstHeading.index).trim() && /^\\(?:section|paragraph)/.test(firstHeading[0])) {
    // Some templates use an unnumbered initial heading for the candidate name.
    // A contact line before the next section identifies this as a header.
    const following = body.slice(firstHeading.index + firstHeading[0].length);
    const next = HEADER_END.exec(following);
    const declaration = /^\s*(?:\[[^\]\n]*]\s*)?\{/.exec(following);
    const title = declaration ? groupAt(following, declaration[0].length - 1) : null;
    if (next && title && !isReferenceSectionTitle(title.value)) {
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
  // A sidebar may begin before its first custom heading. Keep the minipage
  // wrappers balanced so the projected document can still be parsed.
  const wrappers = structure.slice(start, end).match(/\\(?:begin|end)\s*\{minipage\}(?:\s*\[[tcb]\])?(?:\s*\{[\d.]*\\(?:textwidth|linewidth)\})?/g);
  const replacement = ['\n' + HEADER_MARKER, ...(wrappers || []), ''].join('\n');
  return { start, end, value: source.slice(start, end), replacement };
}

function plainLatexText(value) {
  return value
    .replace(/\\begin\s*\{[^}]*\}|\\end\s*\{[^}]*\}/g, '')
    .replace(/\\([A-Za-z@]+)\*?(?:\[[^\]]*\])?|\\([%_#&${}])|[{}]/g,
      (_, command, literal) => literal ?? TEX_TEXT_SYMBOLS.get(command) ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isReferenceSectionTitle(value) {
  const title = plainLatexText(String(value ?? '').replace(/\\['"\x60^~=.]\s*(?:\{(\p{L})\}|(\p{L}))/gu, '$1$2'))
    .normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase();
  return title.split(/[\/|]/).some((part) => {
    const heading = part.trim().replace(/:+$/, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    return REFERENCE_TITLES.has(heading) || REFERENCE_TITLE_VARIANTS.some((pattern) => pattern.test(heading));
  });
}

function privateSections(structure, customSections) {
  const document = /\\begin\s*\{\s*document\s*\}/.exec(structure);
  const documentStart = document ? document.index + document[0].length : 0;
  const tail = structure.slice(documentStart);
  const end = tail.search(/\\end\s*\{\s*document\s*\}/);
  const documentEnd = end < 0 ? structure.length : documentStart + end;
  const commands = /\\(chapter|section|subsection|subsubsection|paragraph|subparagraph|rSection|resumeSection)\*?\s*(?:\[[^\]\n]*]\s*)?\{|\\begin\s*\{\s*(rSection|resumeSection)\s*\}\s*\{/g;
  const levels = ['chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'];
  const sections = customSections.map(({ headerStart, title, titleEnd, scopeEnd, command }) => ({
    start: headerStart, title: { value: title, end: titleEnd }, level: 1, scopeEnd, command,
  }));
  commands.lastIndex = documentStart;
  for (let match; (match = commands.exec(structure)) && match.index < documentEnd;) {
    const title = groupAt(structure, commands.lastIndex - 1);
    if (!title || title.end >= documentEnd) continue;
    sections.push({
      start: match.index, title, level: levels.includes(match[1]) ? levels.indexOf(match[1]) : 1, environment: match[2],
    });
    commands.lastIndex = title.end + 1;
  }
  sections.sort((left, right) => left.start - right.start);
  const replacements = [];
  for (const [index, section] of sections.entries()) {
    const contact = CONTACT_SECTION.test(plainLatexText(section.title.value));
    if (!contact && !isReferenceSectionTitle(section.title.value)) continue;
    const start = section.title.end + 1;
    // A styled referee name can resemble a custom heading. Do not let it
    // terminate the references block of a different heading command.
    const next = sections.slice(index + 1).find(({ level, command }) => level <= section.level &&
      (!command || command === section.command));
    const limit = section.environment ? documentEnd : Math.min(section.scopeEnd ?? documentEnd, next?.start ?? documentEnd);
    // Keep the closing LaTeX environment in the projection.
    const closing = section.environment
      ? new RegExp('\\\\end\\s*\\{\\s*' + section.environment + '\\s*\\}')
      : /\\end\s*\{\s*(?:rSection|resumeSection)\s*\}/;
    const envEnd = closing.exec(structure.slice(start, limit));
    replacements.push({
      start, end: envEnd ? start + envEnd.index : limit,
      replacement: '\n' + (contact ? HEADER_MARKER : REFERENCES_MARKER) + '\n',
    });
  }
  return replacements;
}

function privateDocument(source) {
  const clean = stripLatexComments(source);
  const structure = stripLatexComments(clean, { maskLiterals: true });
  const { sections } = templateCommands(structure);
  return {
    source, clean, header: headerRange(clean, structure, sections), fields: contactValues(clean, structure),
    privateSections: privateSections(structure, sections),
  };
}

function normalizeContactSignature(value) {
  return String(value ?? '').replace(/\r\n/g, '\n');
}

export function assertContactHeaderUnchanged(masterTex, candidateTex) {
  const masterDoc = privateDocument(String(masterTex ?? ''));
  const candidateDoc = privateDocument(String(candidateTex ?? ''));
  const masterHeader = normalizeContactSignature(masterDoc.header?.value ?? '');
  const candidateHeader = normalizeContactSignature(candidateDoc.header?.value ?? '');
  const masterFields = masterDoc.fields.map(({ kind, value }) => `${kind || ''}:${normalizeContactSignature(value)}`);
  const candidateFields = candidateDoc.fields.map(({ kind, value }) => `${kind || ''}:${normalizeContactSignature(value)}`);
  const masterPrivate = masterDoc.privateSections.map(({ start, end }) => normalizeContactSignature(masterDoc.clean.slice(start, end)));
  const candidatePrivate = candidateDoc.privateSections.map(({ start, end }) => normalizeContactSignature(candidateDoc.clean.slice(start, end)));

  const fieldsMatch = masterFields.length === candidateFields.length &&
    masterFields.every((entry, idx) => entry === candidateFields[idx]);
  const privateMatch = masterPrivate.length === candidatePrivate.length &&
    masterPrivate.every((entry, idx) => entry === candidatePrivate[idx]);

  if (masterHeader !== candidateHeader || !fieldsMatch || !privateMatch) {
    throw Object.assign(
      new Error('Generated resume altered protected contact details.'),
      { code: 'CONTACT_HEADER_MUTATION_BLOCKED', statusCode: 422 },
    );
  }
}

export function extractContactInfo(latexSource) {
  const doc = privateDocument(String(latexSource ?? ''));
  const names = new Set();
  const emails = new Set();
  const phones = new Set();
  const profiles = new Set();
  const urls = new Set();
  const scan = (plain) => {
    for (const match of plain.matchAll(EMAIL)) emails.add(match[0].replace(/[.,;]+$/, ''));
    for (const match of plain.matchAll(PHONE)) phones.add(match[0].replace(/[.,;]+$/, ''));
    for (const match of plain.replace(PHONE, '').matchAll(COMPACT_PHONE)) phones.add(match[0]);
    for (const match of plain.matchAll(PROFILE)) profiles.add(match[0].replace(/[.,;]+$/, ''));
    for (const match of plain.matchAll(CONTACT_URL)) urls.add(match[0].replace(/[.,;]+$/, ''));
  };
  if (doc.header?.value) {
    for (const name of headerNames(doc.header.value)) names.add(name);
    scan(plainLatexText(doc.header.value));
  }
  for (const { kind, value, fullName, start } of doc.fields) {
    // A referee's \email or \phone is never the applicant's contact.
    if (doc.privateSections.some((section) => section.replacement.includes(REFERENCES_MARKER) &&
        start >= section.start && start < section.end)) continue;
    const plain = plainLatexText(fullName || value);
    if (!plain) continue;
    if (kind === 'name' || kind === 'author') names.add(plain);
    scan(plain);
  }
  return {
    names: [...names],
    emails: [...emails],
    phones: [...phones],
    profiles: [...profiles],
    urls: [...urls],
  };
}

function maskApplicationText(privacy, value) {
  return privacy.sanitizeText(value)
    .replace(/PBPRIVATE\d+END/g, '[REDACTED]')
    .replace(COMPACT_PHONE, '[REDACTED]');
}

export function createApplicationContextPrivacy(versionTex) {
  const privacy = createResumePrivacy(versionTex);
  // Project while the header and reference section boundaries are still available.
  // Never send the private placeholders used internally for reversible model edits.
  const projectedLatex = privacy.projectLatex(versionTex)
    .replaceAll(HEADER_MARKER, '').replaceAll(REFERENCES_MARKER, '');
  return { projectedLatex, mask: (value) => maskApplicationText(privacy, value) };
}

export function maskContactText(value, ...latexSources) {
  return maskApplicationText(createResumePrivacy(...latexSources), value);
}

const HEADER_LABEL = /^(?:résumé|resume|cv|curriculum vitae|contact(?: details| information)?|personal details)\s*:?$/iu;

function headerNames(value) {
  const nameWords = /^[\p{L}\p{M}.'’\-]+(?: [\p{L}\p{M}.'’\-]+){0,4}$/u;
  for (const line of value.split(/\n|\\\\|\\par\b/)) {
    const text = plainLatexText(line.replace(/\\textbar\b/g, '|')
      .replace(/\\(?:color|vspace\*?)\s*\{[^{}]*\}|\\fontsize\s*\{[^{}]*\}\s*\{[^{}]*\}/g, ''));
    if (!text || HEADER_LABEL.test(text)) continue;
    const name = text.split(/[|｜]|\s+[–—-]\s+/u, 1)[0].replace(/\$+\s*$/, '').trim();
    const parts = name.split(/[,，]/u).map((part) => part.trim());
    if (parts.length === 2 && parts.every((part) => nameWords.test(part))) {
      const [family, given] = parts;
      return [name, family + ',' + given, family + ', ' + given, given + ' ' + family];
    }
    // Most named headers are two to five words. A non-Latin, unspaced name
    // is also usable when it is the first visible text in the header.
    if ((nameWords.test(name) && name.includes(' ')) ||
        /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]{2,8}$/u.test(name)) return [name];
    break;
  }
  return [];
}

/**
 * Create one projection per request. Private values stay in memory and the
 * tokens are stable within this projection. The contact header marker is
 * never an editable value; the original header stays in the local document.
 */
export function createResumePrivacy(...latexSources) {
  return createPrivacyProjection(latexSources);
}

function createPrivacyProjection(latexSources, contactText = []) {
  const values = new Map();
  const needles = new Map();
  const documents = [];
  let compiledNeedles;

  const mask = (value) => {
    if (!values.has(value)) values.set(value, 'PBPRIVATE' + (values.size + 1) + 'END');
    return values.get(value);
  };

  const remember = (value, wordChar) => {
    if (value && value.length < 500 && (wordChar || !needles.has(value))) needles.set(value, wordChar);
  };
  const rememberName = (value) => {
    remember(value, NAME_WORD_CHAR);
    if (/\s/.test(value)) {
      for (const separator of ['-', '_', '\\_', '%20']) remember(value.replace(/\s+/g, separator), NAME_WORD_CHAR);
    }
  };
  for (const value of contactText) rememberName(value);

  for (const source of latexSources) {
    if (!source) continue;
    const document = privateDocument(source);
    documents.push(document);
    const { header, fields } = document;
    if (header) {
      for (const name of headerNames(header.value)) rememberName(name);
      const plain = plainLatexText(header.value);
      for (const pattern of [EMAIL, PHONE, PROFILE, CONTACT_URL, STREET_ADDRESS]) {
        for (const match of plain.matchAll(pattern)) remember(match[0].replace(/[.,;]+$/, ''));
      }
    }
    for (const { kind, value, fullName } of fields) {
      if (kind === 'firstname' || kind === 'lastname' || kind === 'givenname' || kind === 'familyname' || kind === 'surname') continue;
      remember(plainLatexText(fullName || value));
      if (fullName) rememberName(plainLatexText(fullName));
      else if (kind === 'author' || kind === 'name') for (const name of headerNames(value)) rememberName(name);
    }
    const given = fields.find(({ kind }) => kind === 'firstname' || kind === 'givenname');
    const family = fields.find(({ kind }) => kind === 'lastname' || kind === 'familyname');
    if (given && family) rememberName(plainLatexText(given.value + ' ' + family.value));
  }

  if (needles.size) {
    const alternatives = [...needles]
      .sort(([a], [b]) => b.length - a.length)
      .map(([value, wordChar]) => boundedValue(value.split(/\s+/).map(escapeRegExp).join('\\s+'), wordChar));
    compiledNeedles = new RegExp(alternatives.join('|'), 'giv');
  }

  function sanitizeText(value) {
    let text = String(value ?? '');
    for (const pattern of [EMAIL, PHONE, PROFILE]) text = text.replace(pattern, mask);
    // A year before an Experience heading and an employer ending in "Street"
    // can look like one multi-line address. Keep wrapped real addresses masked.
    text = text.replace(STREET_ADDRESS, (match) =>
      match.split(/\r?\n/).some((line) => PDF_SECTION_TITLE.test(line.trim())) ? match : mask(match));
    if (compiledNeedles) text = text.replace(compiledNeedles, mask);
    return text;
  }

  /** Contains only printable TeX structure and the request's private tokens. */
  function projectDoc({ clean, header, fields, privateSections }) {
    const replacements = [...privateSections];
    if (header?.value.trim()) replacements.push(header);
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
      return projectDoc(privateDocument(source));
    },
    // The caller validates which scalar tokens may appear in each editable
    // slot before doing a local restoration. Structural markers stay opaque.
    restoreText(value, format = (original) => original) {
      const byToken = new Map([...values].map(([original, token]) => [token, original]));
      return String(value ?? '').replace(PRIVATE_VALUE_TOKEN, (token) => byToken.has(token) ? format(byToken.get(token)) : token);
    },
  };
}

const PDF_SECTION_TITLE = /^(?:(?:professional |work |relevant |technical |academic |core |selected |career )*(?:summary|profile|objective|experience|employment|education|certifications?|qualifications?|awards?|publications?|projects?|skills?|competencies|languages?|volunteering|interests)|(?:work|career|employment) history|about me|summary of qualifications|个人简介|個人簡介|工作经历|工作經歷|专业技能|專業技能|教育背景|项目经历|項目經歷|学歴|職歴|経験|경력|학력|기술)\s*:?$/iu;
const PDF_REFERENCE_PLACEHOLDER = 'PBPDFREFERENCESEND';
const TEX_LITERAL_ESCAPE = {
  '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '$': '\\$', '&': '\\&', '%': '\\%',
  '#': '\\#', '_': '\\_', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}',
  '<': '\\textless{}', '>': '\\textgreater{}', '|': '\\textbar{}',
};
const TEX_TEXT_SYMBOLS = new Map(Object.entries(TEX_LITERAL_ESCAPE)
  .filter(([, escaped]) => escaped.startsWith('\\text'))
  .map(([symbol, escaped]) => [escaped.slice(1, -2), symbol]));

export function latexLiteral(text) {
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\{}$&%#_~^<>|]/g, (character) => TEX_LITERAL_ESCAPE[character]);
}

function latexUriLiteral(text) {
  // Hyperref normalizes the URL argument separately from the printed label.
  // Keep URI punctuation literal where possible and protect TeX syntax even
  // when the link is nested in a command argument.
  return text.replace(/[\\{}^<>|"\x60\u0000-\u0020\u007f]|%(?![a-f0-9]{2})/gi, encodeURIComponent)
    .replace(/[%#&]/g, (character) => '\\' + character);
}

function linkArguments(source) {
  const structure = stripLatexComments(source, { maskLiterals: true });
  const targets = [];
  const commands = /\\(?:[A-Za-z@]+|[^\r\n])/g;
  for (let match; (match = commands.exec(structure));) {
    const command = match[0];
    if (!['\\href', '\\url', '\\nolinkurl'].includes(command)) continue;
    const argument = /^(?:\s*\[[^\]\n]*\])?\s*\{/.exec(structure.slice(commands.lastIndex));
    if (!argument) continue;
    const target = groupAt(source, commands.lastIndex + argument[0].length - 1);
    if (!target) continue;
    targets.push({ ...target, commandStart: match.index, hidden: command === '\\href' });
    commands.lastIndex = target.end + 1;
  }
  return targets;
}

function restoreLinkTarget(argument, redaction) {
  if (!/PBPRIVATE\d+END/i.test(argument)) return argument;
  // Never substitute private text into a model-authored destination prefix,
  // path or query. Only whole contact links can receive a private value.
  const match = /^(mailto:)?(PBPRIVATE\d+END)$/i.exec(argument.trim());
  if (!match) return null;
  const [, scheme = '', token] = match;
  const value = redaction.restoreText(token);
  if (value === token) return null;
  const isWholeValue = (pattern) => [...value.matchAll(pattern)].some(([found]) => found === value);
  if (!isWholeValue(EMAIL) && (scheme || ![CONTACT_URL, PROFILE].some(isWholeValue))) return null;
  return scheme + latexUriLiteral(value);
}

function restorePdfContacts(source, redaction) {
  const uncommented = stripLatexComments(source);
  const restoreText = (value) => redaction.restoreText(value, latexLiteral);
  let latex = '';
  let visible = '';
  let copied = 0;
  for (const { start, end, commandStart, hidden } of linkArguments(source)) {
    latex += restoreText(source.slice(copied, commandStart));
    visible += restoreText(uncommented.slice(copied, commandStart));
    const argument = source.slice(start, end);
    const target = restoreLinkTarget(argument, redaction);
    if (target !== null) {
      latex += source.slice(commandStart, start) + target + '}';
      if (!hidden) visible += ' ' + restoreText(argument) + ' ';
    }
    // For a rejected \href, leave its label as normal, visible TeX text.
    copied = end + 1;
  }
  return {
    latex: latex + restoreText(source.slice(copied)),
    visible: plainLatexText(visible + restoreText(uncommented.slice(copied))).toLowerCase(),
  };
}

function pdfHeaderNames(lines) {
  const start = lines.findIndex((line) => !HEADER_LABEL.test(line));
  if (start < 0) return [];
  const [first, second] = lines.slice(start, start + 2)
    .map((line) => line.split(/[|｜·•]|\s+[–—-]\s+|\s+(?=\S+@)/u, 1)[0].trim());
  if (!first || PDF_SECTION_TITLE.test(first) || isReferenceSectionTitle(first)) return [];

  // A narrow sidebar can put the given and family names on separate lines.
  // Register one whitespace-flexible name, never two global single-word masks.
  const single = /^[\p{L}\p{M}.'’-]+$/u;
  if (single.test(first) && second && single.test(second) && !HEADER_LABEL.test(second) &&
      !PDF_SECTION_TITLE.test(second) && !isReferenceSectionTitle(second)) {
    return headerNames(first + ' ' + second);
  }

  // A PDF reader may merge the name and a separate title column into one line.
  // Keep the role in the prompt when there is a clear separator or case change.
  const [left] = first.split(/\t+| {2,}/u);
  if (left !== first && headerNames(left).length) return headerNames(left);
  const words = first.split(/\s+/);
  let end = words.length;
  while (end > 2 && /^[\p{Lu}\d.'’/-]+$/u.test(words[end - 1])) end -= 1;
  if (words.length - end >= 2 && /\p{Ll}/u.test(first)) return headerNames(words.slice(0, end).join(' '));
  return headerNames(first);
}

// PDF text has no stable template slots. Keep recognizable identity and
// reference content in a local projection that also survives compile retries.
export function createPdfImportPrivacy(text) {
  const lines = String(text).trim().split(/\r?\n/);
  const firstHeading = lines.findIndex((line) => PDF_SECTION_TITLE.test(line.trim()) || isReferenceSectionTitle(line));
  const headerLines = lines.slice(0, firstHeading < 0 ? lines.length : firstHeading).map((line) => line.trim()).filter(Boolean);
  const header = headerLines.filter((line) => !HEADER_LABEL.test(line)).slice(0, 8).join('\n');
  const [name, ...aliases] = pdfHeaderNames(headerLines);
  const contact = new Set([...(name ? [name] : []), ...[EMAIL, PHONE, PROFILE, CONTACT_URL, STREET_ADDRESS]
    .flatMap((pattern) => [...header.matchAll(pattern)].map((match) => match[0].replace(/[.,;]+$/, '')))]);
  const redaction = createPrivacyProjection([], [...contact, ...aliases]);
  const projected = [];
  const references = [];
  let current;
  for (const line of lines) {
    const label = line.trim();
    if (isReferenceSectionTitle(label)) {
      current = { label, lines: [] };
      references.push(current);
      projected.push(PDF_REFERENCE_PLACEHOLDER);
    } else if (current && !PDF_SECTION_TITLE.test(label)) {
      if (label && !/^--\s*\d+\s+of\s+\d+\s*--$/i.test(label)) current.lines.push(label);
    } else {
      current = null;
      projected.push(line);
    }
  }

  return {
    contacts: [...contact],
    text: redaction.sanitizeText(projected.join('\n')),
    projectLatex: redaction.sanitizeText,
    referenceSections: references.length,
    referenceParagraphs: references.reduce((count, { lines: entries }) => count + entries.length, 0),
    restoreLatex(latex) {
      const source = latex.replaceAll(PDF_REFERENCE_PLACEHOLDER, '');
      const { latex: restored, visible } = restorePdfContacts(source, redaction);
      const missingContact = [...contact].filter((value) => !visible.includes(value.toLowerCase()));
      const headerLatex = missingContact.length
        ? '\n\\begin{center}\\small ' + missingContact.map(latexLiteral).join(' \\quad ') + '\\end{center}\n'
        : '';
      const referenceLatex = references.map(({ label, lines: entries }) =>
        '\n\\section*{' + latexLiteral(label) + '}\n' + entries.map(latexLiteral).join('\\par\n') + '\n').join('');
      return restored.replace('\\begin{document}', (begin) => begin + headerLatex)
        .replace('\\end{document}', (end) => referenceLatex + end);
    },
  };
}
