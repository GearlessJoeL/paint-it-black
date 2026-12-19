(() => {
  const MAX_JD_CHARS = 25000;
  const host = location.hostname.toLowerCase();
  const isHost = (domain) => host === domain || host.endsWith('.' + domain);

  const NOISE_BOARD_RE =
    /^(linkedin(?: jobs)?|indeed|glassdoor|greenhouse|lever|ashby(?:hq)?|workday|myworkdayjobs|smartrecruiters|icims|jobvite|taleo|bamboohr|simplify|wellfound|ziprecruiter|monster|dice|careers?|jobs?|apply(?: now)?|job (?:application|details|description|posting|search|openings?)|search jobs|open positions|about the (?:job|role)|loading[.\u2026]*|home|menu|sign in|log in)$/i;

  const LOCATION_ONLY_RE =
    /^(canada|usa?|u\.s\.a?\.?|united\s+states|united\s+kingdom|uk|remote(\s+work)?|hybrid|on[-\s]?site|north\s+america|europe|emea|apac|global|worldwide|toronto|vancouver|montreal|ottawa|waterloo|hamilton|calgary|edmonton|mississauga|markham|ontario|quebec|british\s+columbia|alberta|new\s+york|san\s+francisco|seattle|austin|boston|chicago|los\s+angeles|london|berlin|singapore|india|china|japan|multiple\s+locations)(\s*,\s*[a-z.\s]+)?$/i;

  const POSTING_ID_RE =
    /^(?:#?\d+(?:[-_]\d+)*|(?:(?:job|req(?:uisition)?)(?:\s*(?:id|number|no\.?))?\s*[:#-]?\s*[a-z]{0,6}|jr?|r)\s*[-_]?\d[\w-]*)$/i;

  // Use job nouns here. Technology terms like "AI" and "Software" also occur in employer names.
  const ROLE_HINT_RE =
    /\b(engineer|engineering|developer|programmer|swe|sde|sre|mts|architect|intern|internship|co-?op|new\s+grad|graduate|analyst|scientist|researcher|manager|director|lead|designer|barista|cashier|server|associate|crew|clerk|coordinator|specialist|consultant|assistant|technician|officer|representative|administrator|nurse|teacher)\b/i;

  function cleanText(raw) {
    return String(raw || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  function cleanJobTitle(raw) {
    if (typeof raw !== 'string') return '';
    let t = cleanText(raw);
    if (!t) return '';
    t = t
      .replace(/^job\s+application\s+for\s+/i, '')
      .replace(/^apply\s+(?:now\s+)?(?:for|to)\s+/i, '')
      .replace(/\s*[\(\[]\s*(?:remote(?:\s+work)?|hybrid|on[-\s]?site|canada|usa?|uk|toronto|vancouver|montreal|ontario|north\s+america|req(?:uisition)?\s*#?\s*\w+|job\s*id\s*[:#]?\s*\w+|\d{4})[^)\]]*[\)\]]/gi, '')
      .replace(/\s*[-–—|,]\s*(?:remote(?:\s+work)?|hybrid|on[-\s]?site|canada|toronto(?:\s*,\s*on)?|ontario|usa?|united\s+states|req(?:uisition)?\s*#?\s*\w+|job\s*id\s*[:#]?\s*\w+)$/gi, '')
      .trim();
    if (!t || t.length > 150 || /[\r\n]/.test(t) || NOISE_BOARD_RE.test(t) || LOCATION_ONLY_RE.test(t) || POSTING_ID_RE.test(t)) return '';
    return t;
  }

  function cleanCompany(raw) {
    if (typeof raw !== 'string') return '';
    let c = cleanText(raw);
    if (!c || /[\r\n]/.test(c) || NOISE_BOARD_RE.test(c)) return '';
    c = c
      .replace(/^at\s+/i, '')
      .replace(/\s+(?:careers?|jobs?)$/i, '')
      .trim();
    if (!c || c.length > 70 || /^wd\d+$/i.test(c) || NOISE_BOARD_RE.test(c) || LOCATION_ONLY_RE.test(c) || POSTING_ID_RE.test(c)) return '';
    return c;
  }

  function stripHtml(html) {
    if (!html) return '';
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(String(html), 'text/html');
      doc.querySelectorAll('script, style, noscript').forEach((n) => n.remove());
      // Inert documents use textContent, which otherwise joins adjacent headings and paragraphs.
      doc.querySelectorAll('br, p, li, div, h1, h2, h3, h4').forEach((n) => n.after('\n'));
      return cleanText(doc.body?.innerText || doc.body?.textContent || '');
    } catch {
      return cleanText(String(html).replace(/<[^>]+>/g, ' '));
    }
  }

  function firstText(selectors, minLength = 1) {
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (!el) continue;
        const txt = cleanText(el.innerText || el.textContent || el.getAttribute('content'));
        if (txt.length >= minLength) return txt;
      } catch {
        // ignore bad selector
      }
    }
    return '';
  }

  function parseJsonLdJobPosting() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    const queue = [];
    const postings = [];

    for (const script of scripts) {
      try {
        const parsed = JSON.parse(script.textContent || '');
        if (Array.isArray(parsed)) queue.push(...parsed);
        else if (parsed && typeof parsed === 'object') queue.push(parsed);
      } catch {
        // ignore invalid JSON-LD
      }
    }

    for (const node of queue) {
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node['@graph'])) queue.push(...node['@graph']);
      if (node.mainEntity) queue.push(...[].concat(node.mainEntity));
      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      if (types.some((type) => typeof type === 'string' && /^(?:https?:\/\/schema\.org\/)?JobPosting$/i.test(type))) postings.push(node);
    }

    // A results page can contain many postings. Never assume the first is the active one.
    const matches = postings.length <= 1 ? postings : postings.filter((posting) => {
      if (typeof posting.url !== 'string' || !posting.url) return false;
      try {
        const currentQuery = new URLSearchParams(location.search);
        const url = new URL(posting.url, location.href);
        return url.origin === location.origin && url.pathname === location.pathname &&
          [...url.searchParams].every(([key, value]) => currentQuery.get(key) === value);
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) return null;
    const [posting] = matches;
    const org = [].concat(posting.hiringOrganization)[0];
    const jobTitle = cleanJobTitle(posting.title) || cleanJobTitle(posting.name);
    const description = typeof posting.description === 'string' ? stripHtml(posting.description) : '';
    if (!jobTitle && description.length < 80) return null;
    return {
      company: cleanCompany(typeof org === 'string' ? org : org?.name),
      jobTitle,
      jobDescription: description.slice(0, MAX_JD_CHARS),
      source: 'json-ld',
    };
  }

  function parseAttribution(text) {
    // Keep hyphens within names, e.g. "Full-Stack Engineer @ North-Star".
    const at = text.match(/^(.+?)\s+(?:at|@)\s+(.+?)(?=\s+[-–—]\s+|[|•·]|$)/i);
    if (at) return { jobTitle: cleanJobTitle(at[1]), company: cleanCompany(at[2]) };
    const hiring = text.match(/^(.+?)\s+hiring\s+(.+?)(?=\s+in\s+|[|•·]|$)/i);
    if (hiring) return { company: cleanCompany(hiring[1]), jobTitle: cleanJobTitle(hiring[2]) };
    return null;
  }

  function parseTitleHeuristics(raw) {
    const clean = cleanText(raw).replace(/^\(\d+\)\s*/, '');
    const explicit = parseAttribution(clean);
    if (explicit) return explicit;

    const parts = clean
      .split(/\s+[-–—]\s+|[|•·]/)
      .map(cleanText)
      .filter((p) => p && !NOISE_BOARD_RE.test(p) && !LOCATION_ONLY_RE.test(p) && !POSTING_ID_RE.test(p));
    const roleIdx = parts.findIndex((p) => ROLE_HINT_RE.test(p));
    if (roleIdx !== -1) {
      const other = parts.find((p, i) => i !== roleIdx && cleanCompany(p) && !ROLE_HINT_RE.test(p));
      return { jobTitle: cleanJobTitle(parts[roleIdx]), company: cleanCompany(other) };
    }
    return parts.length >= 2
      ? { jobTitle: cleanJobTitle(parts[0]), company: cleanCompany(parts[1]) }
      : { jobTitle: '', company: cleanCompany(parts[0]) };
  }

  function companyFromUrl() {
    if (isHost('greenhouse.io') || isHost('lever.co') || isHost('ashbyhq.com')) {
      const slug = location.pathname.split('/').filter(Boolean)[0];
      return /^(embed|job_app|apply|\d+)$/i.test(slug) ? '' : cleanCompany(slug);
    }
    const hostParts = host.replace(/^www\./i, '').split('.');
    if (isHost('myworkdayjobs.com')) return cleanCompany(hostParts[0]);
    const candidate = hostParts.find(
      (p) =>
        p &&
        !/^(jobs|careers|boards|job-boards|apply|hire|talent|recruiting|wd\d+|com|org|io|co|net|ca|us|uk|eu|au|en|fr|de|ai|dev|app|inc|myworkdaysite|workable|breezy|recruitee|eightfold|oraclecloud|successfactors|dayforce|ultipro|paylocity|adp|ukg|avature|phenom|brassring)$/i.test(p) &&
        !NOISE_BOARD_RE.test(p),
    );
    return candidate ? cleanCompany(candidate.charAt(0).toUpperCase() + candidate.slice(1)) : '';
  }

  function extractSiteSpecific() {
    // Keep the card's fields even if the description is available only in structured data.
    const card = (source, jobTitle, company, selectors) => ({
      source, jobTitle, company, jobDescription: firstText(selectors, 80).slice(0, MAX_JD_CHARS),
    });

    // LinkedIn Jobs
    if (isHost('linkedin.com') && /^\/jobs(?:\/|$)/i.test(location.pathname)) {
      const jobTitle = cleanJobTitle(
        firstText([
          '.job-details-jobs-unified-top-card__job-title h1',
          '.job-details-jobs-unified-top-card__job-title',
          '.jobs-unified-top-card__job-title',
          '[data-test-id="job-details-title"]',
          '.top-card-layout__title',
          '.topcard__title',
          'h1.t-24',
        ]),
      );
      const company = cleanCompany(
        firstText([
          '.job-details-jobs-unified-top-card__company-name a',
          '.job-details-jobs-unified-top-card__company-name',
          '.jobs-unified-top-card__company-name a',
          '.jobs-unified-top-card__company-name',
          '.jobs-details-top-card__company-url',
          '.topcard__org-name-link',
          'a[data-tracking-control-name*="company-name"]',
        ]),
      );
      return card('linkedin', jobTitle, company, [
        '#job-details',
        '.jobs-description__content',
        '.jobs-box__html-content',
        '.jobs-description-content__text',
        '.description__text .show-more-less-html__markup',
        '.show-more-less-html__markup',
      ]);
    }

    // Greenhouse
    if (isHost('greenhouse.io')) {
      const jobTitle = cleanJobTitle(firstText(['.app-title', 'h1.section-header', 'h1']));
      const company = cleanCompany(firstText(['.company-name']));
      return card('greenhouse', jobTitle, company, ['.job__description', '.job__description-content', '#content']);
    }

    // Lever
    if (isHost('lever.co')) {
      const jobTitle = cleanJobTitle(firstText(['.posting-headline h2', 'h1', 'h2']));
      return card('lever', jobTitle, '', ['.section-wrapper.page-full-width', '.posting-page .content']);
    }

    // Ashby
    if (isHost('ashbyhq.com')) {
      const jobTitle = cleanJobTitle(firstText(['h1']));
      return card('ashby', jobTitle, '', ['[data-testid="job-posting-description"]', '[class*="jobPostingDescription"]', 'article']);
    }

    // Workday
    if (
      isHost('myworkdayjobs.com') ||
      isHost('myworkdaysite.com') ||
      isHost('workday.com')
    ) {
      const jobTitle = cleanJobTitle(
        firstText(['[data-automation-id="jobPostingHeader"]', 'h2[data-automation-id]', 'h1']),
      );
      return card('workday', jobTitle, '', ['[data-automation-id="jobPostingDescription"]']);
    }

    // Indeed
    if (/(?:^|\.)indeed\./.test(host)) {
      const jobTitle = cleanJobTitle(
        firstText(['h1.jobsearch-JobInfoHeader-title', '[data-testid="jobsearch-JobInfoHeader-title"]', 'h1']),
      );
      const company = cleanCompany(
        firstText([
          '[data-testid="inlineHeader-companyName"] a',
          '[data-testid="inlineHeader-companyName"]',
          '.jobsearch-InlineCompanyRating a',
        ]),
      );
      return card('indeed', jobTitle, company, ['#jobDescriptionText', '.jobsearch-jobDescriptionText']);
    }

    return null;
  }

  function extractGenericContent() {
    const candidates = [
      document.querySelector('[itemprop="description"]'),
      document.querySelector('[class*="job-description" i]'),
      document.querySelector('[id*="job-description" i]'),
      document.querySelector('[class*="jobDescription" i]'),
      document.querySelector('main'),
      document.querySelector('article'),
      document.querySelector('[role="main"]'),
      document.body,
    ].filter(Boolean);

    for (const el of candidates) {
      const text = cleanText(el.innerText || el.textContent || '');
      if (text.length >= 120) {
        return text.slice(0, MAX_JD_CHARS);
      }
    }

    return cleanText(document.body?.innerText || '').slice(0, MAX_JD_CHARS);
  }

  const QUALIFICATIONS_HEADING =
    /^(?:(?:(?:preferred|required|minimum|basic|desired|essential|additional) )?(?:technical (?:and professional )?)?(?:qualifications?|education|requirements?|skills|experience|expertise)|what you(?:'|’)ll (?:bring|need)|what we(?:'|’)re looking for)\s*:?$/i;
  const INTRO_HEADING = /^(?:introduction|about (?:the|this) (?:job|role|position)|job (?:description|summary))\s*:?$/i;
  const DUTIES_HEADING = /^(?:(?:(?:your )?role and |key |your )?responsibilities|what you(?:'|’)ll do)\s*:?$/i;
  const RELATED_JOBS = /^(?:similar|related|recommended|other|more) (?:jobs|positions|roles|openings)\b/i;
  const AFTER_POSTING =
    /^(?:about (?:the )?(?:business unit|company|team|organization|employer|us)|(?:your )?life (?:@|at) .+|other (?:relevant )?job details|job (?:title|id)|apply(?: now| for this job)?|share(?: this job)?|back to .+|follow us|privacy(?: policy| notice)?|cookie (?:settings|preferences)|terms of use)\s*:?$/i;

  // Some JobPosting descriptions contain only the responsibilities. Extend them only when
  // the same text occurs before a distinct qualifications section in the visible posting.
  function visibleWithQualifications(snippet) {
    if (snippet.split('\n').some((line) => QUALIFICATIONS_HEADING.test(line.trim()))) return '';
    const normalize = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const reference = normalize(snippet);
    if (reference.length < 64) return '';
    const offset = Math.floor((reference.length - 64) / 2);
    const anchor = reference.slice(offset, offset + 64);
    const containers = new Set([
      document.querySelector('article'), document.querySelector('main'),
      document.querySelector('[role="main"]'), document.body,
    ]);
    for (const el of containers) {
      if (!el?.innerText) continue;
      const lines = cleanText(el.innerText.slice(0, MAX_JD_CHARS * 3).replace(/\b(?:https?:\/\/|www\.)\S+/gi, ''))
        .split('\n').map((line) => line.trim()).filter(Boolean);
      const related = lines.findIndex((line) => RELATED_JOBS.test(line));
      if (related !== -1) lines.length = related;
      const qualifications = lines.findIndex((line) => QUALIFICATIONS_HEADING.test(line));
      if (qualifications < 1) continue;
      const before = lines.slice(0, qualifications);
      const intro = before.findLastIndex((line) => INTRO_HEADING.test(line));
      const start = intro === -1 ? before.findLastIndex((line) => DUTIES_HEADING.test(line)) : intro;
      const context = before.slice(Math.max(0, start)).join('\n');
      if (!normalize(context).includes(anchor)) continue;
      const rest = lines.slice(qualifications);
      const end = rest.findIndex((line) => AFTER_POSTING.test(line));
      if (end !== -1) rest.length = end;
      if (!rest.some((line) => !QUALIFICATIONS_HEADING.test(line))) continue;
      const prefix = start === -1 ? snippet : context;
      const full = [prefix, ...rest].join('\n').slice(0, MAX_JD_CHARS);
      if (full.length > snippet.length) return full;
    }
    return '';
  }

  const selection = cleanText(window.getSelection()?.toString() || '').slice(0, MAX_JD_CHARS);
  const jsonLd = parseJsonLdJobPosting();
  const specific = extractSiteSpecific();
  const metaTitle = firstText(['meta[property="og:title"]', 'meta[name="twitter:title"]']);
  const docHints = parseTitleHeuristics(document.title);
  const metaHints = parseTitleHeuristics(metaTitle);
  const pageTitle = !docHints.jobTitle && metaHints.jobTitle ? metaTitle : document.title || metaTitle;
  const titleHint = docHints.jobTitle || metaHints.jobTitle;

  const itemTitle = cleanJobTitle(firstText(['[itemprop="title"]']));
  const itemCompany = cleanCompany(firstText(['[itemprop="hiringOrganization"] [itemprop="name"]', '[itemprop="hiringOrganization"]']));
  const h1Title = cleanJobTitle(firstText(['main h1', 'article h1', 'h1']));
  const heading = specific?.jobTitle || jsonLd?.jobTitle || itemTitle ||
    (ROLE_HINT_RE.test(h1Title) ? h1Title : '') || titleHint || h1Title;
  const attribution = parseAttribution(heading);
  const jobTitle = attribution ? attribution.jobTitle || titleHint : heading;
  // The entire heading can be a position, including a dash and its specialty.
  const docCompany = cleanText(document.title).toLowerCase() === jobTitle.toLowerCase() ? '' : docHints.company;
  const metaCompany = cleanText(metaTitle).toLowerCase() === jobTitle.toLowerCase() ? '' : metaHints.company;
  // A board tenant slug is only a fallback. Prefer the displayed employer or posting metadata.
  const company = specific?.company || jsonLd?.company || itemCompany || attribution?.company ||
    (docHints.jobTitle && docCompany) || (metaHints.jobTitle && metaCompany) ||
    cleanCompany(firstText(['meta[property="og:site_name"]'])) ||
    (docCompany !== jobTitle && docCompany) || (metaCompany !== jobTitle && metaCompany) ||
    companyFromUrl();

  const JD_SECTION_PATTERNS = [
    /\bresponsibilities\b/i,
    /\bqualifications\b/i,
    /\brequirements\b/i,
    /\bwhat you(?:'ll| will) do\b/i,
    /\babout the role\b/i,
    /\bminimum qualifications\b/i,
    /\bpreferred qualifications\b/i,
    /\byou have\b/i,
    /\bexperience with\b/i,
    /\bbachelor(?:'s)?\b/i,
    /\bequal opportunity\b/i,
  ];

  const JOB_URL_RE =
    /(?:\/(?:jobs?|careers?|positions?|openings?|postings?|requisitions?|vacancies|role)\b|[?&](?:currentJobId|gh_jid|ashby_jid|jk|vjk|jobId|requisitionId)=)/i;

  function detectJobPage({ specific, jsonLd, jobTitle, jobDescription }) {
    const isLinkedInJobsRoute = isHost('linkedin.com') && /^\/jobs(?:\/|$)/i.test(location.pathname);

    // Wait for LinkedIn Jobs SPA right-hand pane instead of scraping search card lists
    const hasStructuredDetail = /^\/jobs\/view\//i.test(location.pathname) && jsonLd?.jobDescription.length >= 80;
    if (isLinkedInJobsRoute && !specific?.jobDescription && !hasStructuredDetail) {
      return { isJobPage: false, pendingSpaLoad: true };
    }

    if (specific && specific.jobDescription?.length >= 80) {
      return { isJobPage: true, pendingSpaLoad: false };
    }
    if (jsonLd && jobDescription.length >= 80) {
      return { isJobPage: true, pendingSpaLoad: false };
    }

    const hasExplicitJdContainer = Boolean(
      document.querySelector(
        '[itemprop="description"], [class*="job-description" i], [id*="job-description" i], [class*="jobDescription" i]',
      ),
    );
    if (hasExplicitJdContainer && jobDescription.length >= 200) {
      return { isJobPage: true, pendingSpaLoad: false };
    }

    const jdSignals = JD_SECTION_PATTERNS.reduce(
      (count, re) => count + (re.test(jobDescription) ? 1 : 0),
      0,
    );
    const hasJobUrl = JOB_URL_RE.test(location.pathname + location.search);

    if (hasJobUrl && jobDescription.length >= 250 && (jdSignals >= 2 || Boolean(jobTitle))) {
      return { isJobPage: true, pendingSpaLoad: false };
    }
    if (jobDescription.length >= 450 && jdSignals >= 3) {
      return { isJobPage: true, pendingSpaLoad: false };
    }

    const maybeSpaLoading =
      (host.includes('myworkdayjobs.com') ||
        host.includes('myworkdaysite.com') ||
        /(?:^|\.)indeed\./.test(host) ||
        hasJobUrl) &&
      jobDescription.length < 200;

    return { isJobPage: false, pendingSpaLoad: maybeSpaLoading };
  }

  let jobDescription = '';
  let extractorSource = 'generic';

  if (selection.length >= 100) {
    jobDescription = selection;
    extractorSource = 'selection';
  } else if (specific?.jobDescription) {
    jobDescription = specific.jobDescription;
    extractorSource = specific.source;
  } else if (jsonLd?.jobDescription.length >= 80) {
    const full = visibleWithQualifications(jsonLd.jobDescription);
    jobDescription = full || jsonLd.jobDescription;
    extractorSource = full ? 'job-details' : 'json-ld';
  } else {
    jobDescription = extractGenericContent();
    extractorSource = 'generic';
  }

  const { isJobPage, pendingSpaLoad } = detectJobPage({
    specific,
    jsonLd,
    jobTitle,
    jobDescription,
  });

  return {
    url: location.href,
    pageTitle,
    company,
    jobTitle,
    jobDescription,
    selection,
    extractorSource,
    isJobPage,
    pendingSpaLoad,
  };
})();
