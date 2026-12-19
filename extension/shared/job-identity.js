// The page, the selected text, and the model can each describe a different job.
// Use the same checks before displaying hints and before naming a new archive.
const GENERIC = /^(?:unknown(?: company| employer| role| job title)?|not (?:specified|provided|available)|n\/?a|none|null|undefined|company(?: name)?|employer|role|position|title|job title|job (?:application|description|details|posting|search)|about (?:us|the job|the role)|overview|home|search jobs|apply(?: now)?|careers?|jobs?|sign in|log in|linkedin|indeed|glassdoor|greenhouse|lever|ashby(?:hq)?|workday|myworkdayjobs|smartrecruiters|icims|jobvite|taleo|bamboohr|simplify|wellfound|ziprecruiter|monster|dice)$/i;
const LOCATION = /^(?:remote(?: work)?|hybrid|on[- ]?site|canada|usa?|u\.s\.a?\.?|united states|united kingdom|uk|north america|europe|emea|apac|worldwide|toronto|vancouver|montreal|ottawa|waterloo|calgary|ontario|quebec|british columbia|new york|san francisco|seattle|austin|boston|chicago|los angeles|london|berlin|singapore|multiple locations)(?:,\s*[\w. ]+)?$/i;
const ROLE = /\b(?:engineer(?:ing)?|developer|architect|programmer|intern(?:ship)?|co-?op|swe|sde|sre|analyst|scientist|researcher|manager|director|lead|designer|associate|coordinator|specialist|consultant|assistant|technician|officer|representative|administrator|clerk|cashier|barista|nurse|teacher)\b/i;
const SEPARATOR = /\s*[|•·]\s*|\s+[-–—]\s+/;
// Keep aligned with the standalone content script (extract-jd.js).
const POSTING_ID_RE = /^(?:#?\d+(?:[-_]\d+)*|(?:(?:job|req(?:uisition)?)(?:\s*(?:id|number|no\.?))?\s*[:#-]?\s*[a-z]{0,6}|jr?|r)\s*[-_]?\d[\w-]*)$/i;
const text = (value) => typeof value === 'string' ? value.trim() : '';

function clean(value, field) {
  let name = text(value);
  if (!name || name.length > 180 || /[\r\n<>]|https?:\/\/|PBPRIVATE|\[PRIVATE_|[\w.]+@[\w.]+/i.test(name)) return '';
  name = name.replace(/^\(\d+\)\s*/, '').replace(/\s+/g, ' ');
  if (field === 'jobTitle') {
    name = name.replace(/^(?:job application for|apply (?:now )?for)\s+/i, '')
      .replace(/\s*[(\[](?:remote(?: work)?|hybrid|on[- ]?site|req(?:uisition)?\b|job id\b)[^)\]]*[)\]]/gi, '')
      .replace(/(?:\s*[-–—|,]\s*(?:remote(?: work)?|hybrid|on[- ]?site|canada|toronto(?:,\s*on)?|usa?|united states|(?:req(?:uisition)?|job id)\s*[:#]?\s*[\w-]+))+$/i, '').trim();
  } else {
    name = name.replace(/\s+(?:careers?|jobs?)$/i, '');
  }
  if (!/\p{L}/u.test(name) || GENERIC.test(name) || LOCATION.test(name) || POSTING_ID_RE.test(name) || /[|•]|^wd\d+$/i.test(name)) return '';
  return name;
}

function normalized(value) {
  return text(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim();
}

function key(name, field) {
  const value = normalized(name);
  return field === 'companyName' ? value.replace(/ (?:inc|incorporated|corp|corporation|llc|ltd|limited|plc)$/, '') : value;
}

export function sameJobPosting(left, right) {
  let incomplete = false;
  for (const field of ['companyName', 'jobTitle']) {
    const a = key(left?.[field], field);
    const b = key(right?.[field], field);
    if (a && b && a !== b) return false;
    if (!a || !b) incomplete = true;
  }
  if (!incomplete) return true;
  // Some boards swap jobs in place. Missing fields alone cannot establish a match.
  const description = (job) => text(job?.jobDescription).replace(/\s+/g, ' ');
  const previous = description(left);
  return Boolean(previous && previous === description(right));
}

function headline(raw) {
  const parts = raw.split(SEPARATOR).filter((part) => clean(part, 'jobTitle'));
  const at = parts[0]?.match(/^(.{1,100}?)\s+(?:at|@)\s+(.{1,80})$/i);
  if (at) return { jobTitle: clean(at[1], 'jobTitle'), companyName: clean(at[2], 'companyName') };
  const hiring = parts[0]?.match(/^(.{1,80}?)\s+(?:is )?hiring\s+(.+?)(?:\s+in\s+.+)?$/i);
  if (hiring) return { companyName: clean(hiring[1], 'companyName'), jobTitle: clean(hiring[2], 'jobTitle') };
  const roles = parts.filter((part) => ROLE.test(part));
  if (roles.length !== 1) return {};
  const other = parts.length === 2 ? parts.find((part) => part !== roles[0]) : '';
  return { jobTitle: clean(roles[0], 'jobTitle'), companyName: clean(other, 'companyName') };
}

function descriptionFields(description) {
  const fields = {};
  const lines = description.slice(0, 4000).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const labelPattern = /^(company(?: name)?|employer|hiring organization|job title|title|position(?: title)?|role)\s*[:：]\s*(.+)$/i;
  for (const line of lines.slice(0, 32)) {
    // Only split inline labels after an actual label, never inside "About the Role:".
    const parts = line.split(/[|•·]/).filter((part) => labelPattern.test(part.trim()));
    for (const part of parts.flatMap((value) => value.split(/\s+(?=(?:company|employer|job title|position|role|location|job id)\s*[:：])/i))) {
      const label = part.trim().match(labelPattern);
      if (!label) continue;
      const field = /^(?:company|employer|hiring)/i.test(label[1]) ? 'companyName' : 'jobTitle';
      fields[field] ||= clean(label[2], field);
    }
  }
  const hints = {};
  for (const line of lines.slice(0, 6)) {
    // Limit free-form matching to a heading or a hiring statement, never a
    // mention of a tool, customer, or previous employer in the requirements.
    const hiring = line.match(/^(.{1,70}?)\s+(?:is (?:hiring|seeking|looking for)|seeks)\s+(?:an?\s+)?(.{1,100}?)(?=\s+(?:to|who|for|with|in|at|on)\s|[.!?]|$)/i);
    if (hiring && !/^(?:we|our (?:client|team|company)|the company|this role)$/i.test(hiring[1])) {
      hints.companyName = clean(hiring[1], 'companyName');
      if (!/\b(?:individual|someone|person|people|candidate|team|talent)\b/i.test(hiring[2])) {
        hints.jobTitle = clean(hiring[2], 'jobTitle');
      }
      break;
    }
    if (line.length > 160 || /[.!?:]$|:\s|\b(?:we|you|our|your|will|must|experience|looking|join|work)\b/i.test(line)) continue;
    if (!/\s+(?:at|@)\s+/i.test(line)) continue;
    const pair = headline(line);
    if (pair.companyName && ROLE.test(pair.jobTitle)) {
      fields.companyName ||= pair.companyName;
      fields.jobTitle ||= pair.jobTitle;
      break;
    }
  }
  return { fields, hints };
}

export function resolveJobIdentity(input, analysis = {}) {
  const description = text(input.jobDescription).slice(0, 25000);
  const pageTitle = text(input.pageTitle).slice(0, 300);
  const { fields, hints } = descriptionFields(description);
  const fullRole = clean(input.jobTitle, 'jobTitle');
  const roleOnlyTitle = fullRole && normalized(fullRole) === normalized(pageTitle) && !/\s(?:at|@|hiring)\s/i.test(pageTitle);
  const page = roleOnlyTitle ? { jobTitle: fullRole } : headline(pageTitle);
  const body = ' ' + normalized(description) + ' ';
  const title = ' ' + normalized(pageTitle) + ' ';
  function resolve(field, manual) {
    if (manual && text(input[field])) return text(input[field]);
    const captured = clean(input[field], field);
    const proposed = clean(analysis[field], field);
    const explicit = fields[field];
    const supported = (source, name) => name && source.includes(' ' + key(name, field) + ' ');
    const equivalent = (name) => key(name, field) === key(proposed, field);
    if (explicit) return equivalent(explicit) ? proposed : explicit;
    // Independent agreement between the page title and posting is stronger
    // than a single quote mentioning a customer, team, or tool.
    if (field === 'companyName' && page[field] && !hints[field] && supported(body, page[field])) {
      return equivalent(page[field]) ? proposed : page[field];
    }
    // A product in the position isn't necessarily the employer.
    const inWrongField = field === 'companyName' && (roleOnlyTitle || page.companyName) && !equivalent(page.companyName)
      && supported(' ' + normalized(page.jobTitle) + ' ', proposed);
    // Never shorten a confirmed advertised position to just its generic suffix.
    if (field === 'jobTitle' && page.jobTitle && key(captured, field) === key(page.jobTitle, field)
        && supported(' ' + normalized(captured) + ' ', proposed)) return captured;
    const quote = text(analysis.jobIdentityEvidence?.[field]);
    const cited = quote && quote.length <= 300 && (description.includes(quote) || pageTitle.includes(quote))
      && supported(' ' + normalized(quote) + ' ', proposed);
    if (cited && !inWrongField) return proposed;
    if (hints[field] && equivalent(hints[field])) return proposed;
    if (!quote && !inWrongField && supported(body, proposed)) return proposed;
    if (hints[field]) return hints[field];
    if (supported(body, captured)) return captured;
    if (!quote && !inWrongField && supported(title, proposed)) return proposed;
    return captured || page[field] || '';
  }
  return {
    companyName: resolve('companyName', input.companyManual),
    jobTitle: resolve('jobTitle', input.jobTitleManual),
  };
}
