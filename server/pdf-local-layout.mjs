import { latexLiteral } from './resume-privacy.mjs';

// Keep decoding off the critical path for local models when the PDF text
// already has unambiguous section, job and bullet boundaries. A null result
// hands the entire document to normal conversion. Never drop an unknown row.
const WORK = /^(?:(?:professional|work|relevant|research) experience|experience|employment(?: history)?|work history)$/i;
const OTHER = /^(?:(?:professional |technical |core |selected )?(?:summary|profile|objective|education|skills|tools|qualifications|certifications?|languages?|projects?|installations|awards?|recognition|community|interests|volunteering|publications?))$/i;
const MONTH = '(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.? )?';
const DATE = MONTH + '(?:19|20)\\d{2}';
const JOB = new RegExp('^(.{2,85}?)\\s+(' + DATE + ' *(?:[-–—]|to) *(?:' + DATE + '|present|current))$', 'i');
const DATED_ENTRY = new RegExp('^(.{2,90}?)\\s+(' + DATE + ')$', 'i');
const ITEM = /^[•▪●] +/u;

// Dates can follow either the organization or the role on the next line.
function jobHeading(lines, index) {
  const first = lines[index];
  const second = lines[index + 1];
  if (!first || !second || first.length > 110 || second.length > 110 ||
      ITEM.test(first) || ITEM.test(second) || !ITEM.test(lines[index + 2])) return null;
  const organization = JOB.exec(first);
  const role = JOB.exec(second);
  if (Boolean(organization) === Boolean(role)) return null;
  const columns = (organization ? second : first).split('\t');
  if (columns.length > 2) return null;
  const [label, location = ''] = columns;
  return [organization?.[1] ?? label, organization?.[2] ?? role[2], role?.[1] ?? label, location];
}

function entryRows(lines, projects = false) {
  const out = [];
  let index = 0;
  const headingAt = (i) => {
    if (!projects) return jobHeading(lines, i);
    const fields = lines[i].split('\t');
    return fields.length === 2 && ITEM.test(lines[i + 1]) ? fields : null;
  };
  while (index < lines.length) {
    const heading = headingAt(index);
    if (!heading) return null;
    index += projects ? 1 : 2;
    const command = projects ? '\\resumeProjectHeading' : '\\resumeSubheading';
    out.push(command + '{' + heading.map(latexLiteral).join('}{') + '}',
      '\\resumeItemListStart');
    while (ITEM.test(lines[index])) {
      let item = lines[index++].replace(ITEM, '');
      while (index < lines.length && !ITEM.test(lines[index]) && !headingAt(index)) {
        // Long continuations may start with a proper noun. Still require a
        // sentence boundary and reject a new column or a standalone heading.
        const continuation = lines[index];
        const wrappedSentence = item.length >= 70 && continuation.length >= 50 && /[.!?]$/.test(continuation);
        if (/[.!?]$/.test(item) || continuation.includes('\t') ||
            (!/^[\p{Ll}\d]/u.test(continuation) && !wrappedSentence)) return null;
        item += ' ' + continuation;
        index += 1;
      }
      out.push('\\resumeItem{' + latexLiteral(item) + '}');
    }
    out.push('\\resumeItemListEnd');
  }
  return out;
}

function otherRows(title, lines) {
  if (/projects?$/i.test(title) && lines.some((line) => ITEM.test(line))) return entryRows(lines, true);
  if (/skills$/i.test(title) && lines.every((line) => /^[^:]{2,30}: .+/.test(line))) {
    return ['\\begin{itemize}[label={},leftmargin=0pt,nosep]', ...lines.map((line) => {
      const end = line.indexOf(':') + 1;
      return '\\item \\textbf{' + latexLiteral(line.slice(0, end)) + '}' + latexLiteral(line.slice(end));
    }), '\\end{itemize}'];
  }
  if (/education$/i.test(title) && lines.some((line) => line.includes('\t'))) {
    return lines.map((line) => {
      const [left, ...right] = line.split('\t');
      const divider = left.indexOf(' | ');
      const main = divider > 0
        ? '\\textbf{' + latexLiteral(left.slice(0, divider)) + '}' + latexLiteral(left.slice(divider))
        : latexLiteral(left);
      return [main, ...right.map(latexLiteral)].join('\\hfill ') + '\\par';
    });
  }
  if (/summary|profile|objective/i.test(title)) return [latexLiteral(lines.join(' '))];
  if (/tools|skills|languages|interests/i.test(title)) return [lines.map(latexLiteral).join(', ')];
  // Keep multi-line entries in reading order. Join only wrapped lines.
  const rows = [];
  for (const line of lines) {
    if (rows.length && /^\p{Ll}/u.test(line)) rows[rows.length - 1] += ' ' + line;
    else rows.push(line);
  }
  return rows.map((row) => {
    const dated = DATED_ENTRY.exec(row);
    if (!dated || !/\p{L}/u.test(dated[1]) || JOB.test(row)) return latexLiteral(row) + '\\par';
    return '\\addvspace{4pt}\\textbf{' + latexLiteral(dated[1]) + '}\\hfill\\textit{' + dated[2] + '}\\par';
  });
}

function headerRows(lines) {
  if (!lines.length) return [];
  const [first, ...contact] = lines.filter((line) => !/^contact( information| details)?$/i.test(line));
  const identity = /^(PBPRIVATE\d+END)(?:\s+(.+))?$/.exec(first);
  if (!identity || contact.some((line) => line.length > 120 || ITEM.test(line))) return null;
  const out = ['\\begin{center}', '{\\LARGE\\textbf{' + identity[1] + '}}\\par'];
  if (identity[2]) contact.unshift(identity[2]);
  if (contact.length > 1 && /^[A-Z ]+$/.test(contact[0])) out.push('\\textbf{' + contact.shift() + '}\\par');
  out.push(contact.map(latexLiteral).join(' \\textbar{} '), '\\end{center}');
  return out;
}

export function localPdfBody(projectedText) {
  if (projectedText.length > 6500 || /PBPDFREFERENCESEND/.test(projectedText)) return null;
  const lines = projectedText.split('\n').map((line) => line.trim()).filter(Boolean);
  const sections = lines.flatMap((line, i) => WORK.test(line) || OTHER.test(line) ? [i] : []);
  if (!sections.some((i) => WORK.test(lines[i])) || sections[0] > 8) return null;
  const out = headerRows(lines.slice(0, sections[0]));
  if (!out) return null;
  for (const [index, start] of sections.entries()) {
    const title = lines[start];
    const content = lines.slice(start + 1, sections[index + 1]);
    if (!content.length || content.some((line) => line.includes('PBPRIVATE'))) return null;
    const rows = WORK.test(title) ? entryRows(content) : otherRows(title, content);
    if (!rows) return null;
    out.push('\\section{' + latexLiteral(title) + '}', ...rows);
  }
  return out.join('\n');
}
