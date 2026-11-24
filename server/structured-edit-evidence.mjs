const SOURCE_KINDS = new Set(['user', 'resume', 'experience']);
const CLAUSE_BREAK = /[.!?]\s+|[。！？；]\s*|[\r\n;]+|(?:,\s*|\s+)(?:but|however)\s+|(?:,\s*(?:and\s+)?|\s+(?:and|then)\s+)(?=(?:please\s+)?(?:add|include|mention|highlight|put|claim|say|rewrite|change|fix|insert|append)\b)|[，,]\s*(?=(?:请|請)?(?:帮我|幫我|把|加到|添加|放到|写进|寫進|写入))/giu;
const UNSUPPORTED_CONTEXT = /\b(?:no|not|never|without|cannot|can['’]t|didn['’]t|don['’]t|hadn['’]t|haven['’]t|isn['’]t|weren['’]t|wouldn['’]t|might|maybe|possibly|could|may have|if|pretend|invent|fabricat\w*|make up|as if|example|hypothetical|(?:claim|say|imply|assert) (?:that|i|we)|plan to|want to|hope to|intend to|going to|future|aspirational|job (?:posting|description)|(?:this|the) posting)\b|没有|沒有|没用|沒用|没做|沒做|未曾|从未|從未|不曾|可能|假设|假設|计划|計劃|打算|预计|預計|将会|將會|未来|未來|捏造/iu;
const REQUEST = /^(?:please\s+)?(?:(?:i|we)\s+(?:wanna|want to|would like to|need to)\s+|(?:i|we)['’]d like to\s+|(?:can|could|would|will) you\s+)?(?:please\s+)?(?:add|include|mention|incorporate|highlight|emphasize|put|work)\s+/i;
const OWNED_FACT = /^(?:my|our)\s+(?:(?:[\p{L}\p{N}.+\-]+\s+){0,8}(?:experience|role|work|research|projects?|publications?|papers?|skills?|certifications?|training|credentials?)\b|(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:years?|months?|weeks?)\s+as\b)/iu;
const WORD_EDGE = /[\p{L}\p{M}\p{N}+#]/u;
const HAN = /\p{Script=Han}/u;
const CONNECTORS_ONLY = /^(?:[\s,.;:!?，、。！？；()&—–]|\band\b|和|及)*$/iu;
const SENTENCE_BREAK = /[.!?;。！？；]/u;
const CLAIM_ACTION = /^(?:applied|coordinated|completed|contributed|created|delivered|designed|developed|deployed|documented|earned|evaluated|helped|implemented|improved|increased|led|maintained|managed|optimized|presented|processed|published|received|reduced|researched|served|supported|tested|trained|used|verified|worked|wrote)\b/;
const CLAIM_FRAGMENT = /^(?:[<>+=-]?\d|(?:about|approximately|as|at least|by|for|from|in|of|over|roughly|since|to|using|with|duration|years?|months?|weeks?|days?|hours?|minutes?|seconds?)\b|为期|為期|超过|超過|至少|约|約)/iu;
const SKILL_LABEL = /^[\p{L}\p{M}\p{N}./+#() -]{1,80}$/u;
const SKILL_USAGE = /^(?:used|using|applied|practiced|tested|implemented|developed|deployed|maintained|researched|taught|worked (?:as|with|on|in)|experience (?:with|in|using)|proficiency in|proficient in|trained in|learned)\b/;
const SKILL_LIST = /^\s*(?:technical skills|skills|languages|programming languages|tools|frameworks|libraries|databases|platforms)\s*:/i;
const CHINESE_SUBJECT = /^(?:在[^，,]+[，,]\s*)?我(?:们|們)?(?:曾经|曾經|曾|已经|已經|已)?\s*/u;
const CHINESE_ACTION = /^(?:使用|用过|用過|用|开发|開發|设计|設計|负责|負責|担任|擔任|从事|從事|参与|參與|研究|构建|構建|建立|完成|领导|領導|维护|維護|实现|實現|发表|發表|获得|獲得|改善|提高|降低|缩短|縮短|工作|学习|學習)/u;
const CHINESE_DIGITS = '零一二三四五六七八九';
const OMIT_WORDS = new Set(['a', 'an', 'the', 'i', 'we', 'my', 'our', 'and', 'primarily', 'mainly']);
const WORD_ALIASES = new Map([
  ['authored', 'wrote'], ['built', 'developed'], ['created', 'developed'],
  ['decreased', 'reduced'], ['cut', 'reduced'], ['assisted', 'helped'],
  ['working', 'worked'], ['cnns', 'cnn'], ['apis', 'api'],
  ['about', 'approximately'], ['roughly', 'approximately'],
]);
const NUMBER_WORDS = new Map([
  ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'], ['five', '5'],
  ['six', '6'], ['seven', '7'], ['eight', '8'], ['nine', '9'], ['ten', '10'],
  ['eleven', '11'], ['twelve', '12'],
]);
const UNITS = new Map([
  ['ms', 'millisecond'], ['milliseconds', 'millisecond'],
  ['s', 'second'], ['sec', 'second'], ['secs', 'second'], ['seconds', 'second'],
  ['min', 'minute'], ['mins', 'minute'], ['minutes', 'minute'],
  ['hr', 'hour'], ['hrs', 'hour'], ['hours', 'hour'],
  ['days', 'day'], ['weeks', 'week'], ['months', 'month'],
  ['yr', 'year'], ['yrs', 'year'], ['years', 'year'],
]);
const QUANTITY = /\b(?<lead>from)\s+(?<from>\d+(?:\.\d+)?)(?:\s+(?<firstUnit>[\p{L}]+))?\s+(?:(?:down|up)\s+)?to\s+(?<to>\d+(?:\.\d+)?)\s+(?<unit>[\p{L}]+)\b/giu;

function exactSpan(text, snippet) {
  if (typeof snippet !== 'string' || !snippet.trim() || snippet !== snippet.trim()) return null;
  const start = text.indexOf(snippet);
  if (start < 0 || text.indexOf(snippet, start + 1) !== -1) return null;
  const end = start + snippet.length;
  const adjacent = (left, right) => WORD_EDGE.test(left || '') && WORD_EDGE.test(right || '') && !HAN.test(left + right);
  if (adjacent(text[start - 1], snippet[0]) || adjacent(text[end], snippet.at(-1))) return null;
  return { start, end };
}

function sourceClause(text, span) {
  let start = 0;
  for (const delimiter of text.matchAll(CLAUSE_BREAK)) {
    const end = delimiter.index + delimiter[0].length;
    if (end <= span.start) start = end;
    else if (delimiter.index >= span.end - 1) return text.slice(start, delimiter.index + 1).trim();
    else if (end < span.end) return '';
  }
  return text.slice(start).trim();
}

function userEvidenceText(source, span) {
  const clause = sourceClause(source, span)
    .replace(/^(?:(?:yes|sure|actually|also)[,:]?\s+)+/i, '');
  const afterRequest = clause.replace(REQUEST, '');
  const owned = OWNED_FACT.test(afterRequest);
  // The request can supply a fact as its object. Its rationale is not evidence.
  if (owned) {
    const clauseBody = afterRequest.split(/\s+(?:to|in|into|under)\s+(?:the\s+|my\s+|our\s+)?(?:professional\s+|technical\s+)?(?:highlights|summary|skills)\b/i, 1)[0];
    const quote = source.slice(span.start, span.end);
    return !UNSUPPORTED_CONTEXT.test(clauseBody) && clauseBody.includes(quote) ? clauseBody : '';
  }
  if (afterRequest !== clause || /[?？]$/.test(clause) || UNSUPPORTED_CONTEXT.test(clause)) return '';
  const chinese = clause.match(CHINESE_SUBJECT);
  if (chinese && CHINESE_ACTION.test(clause.slice(chinese[0].length)) &&
      clause.includes(source.slice(span.start, span.end))) return clause;
  const unscoped = clause.replace(/^(?:at|in|for|on)\s+[^,]+,\s*/i, '');
  return /^(?:(?:i|we)\s+(?!(?:wanna|will|would|should|must|please|need|wish)\b)|(?:i|we)['’]ve\s+)\p{L}/iu.test(unscoped) &&
    unscoped.includes(source.slice(span.start, span.end)) ? unscoped : '';
}

function chineseQuantity(raw) {
  const value = raw.replace(/[两兩]/g, '二').replace(/〇/g, '零');
  const parts = value.split('十');
  if (parts.length === 2) {
    const [tens, ones] = parts;
    const high = tens ? CHINESE_DIGITS.indexOf(tens) : 1;
    const low = ones ? CHINESE_DIGITS.indexOf(ones) : 0;
    if (high >= 0 && low >= 0) return String(high * 10 + low);
  } else if (value.length === 1) {
    return String(CHINESE_DIGITS.indexOf(value));
  }
  return raw;
}

function words(value) {
  const cleaned = value.normalize('NFKC').toLowerCase()
    .replace(/\\(?:textbf|textit|textnormal|texttt|emph|underline)(?=\s*\{)/g, '')
    .replace(/[{}]/g, '').replace(/\\([%&#_$])/g, '$1')
    .replace(/\b(?:my|our) experience as (.+?) working\s+(?=(?:primarily\s+|mainly\s+)?(?:on|with|in)\b)/g, 'worked as $1 ')
    .replace(/\b(?:my|our) experience as\b/g, 'worked as')
    .replace(/\b(?:i|we)['’]ve\s+/g, '')
    .replace(CHINESE_SUBJECT, '')
    .replace(CHINESE_ACTION, (action) => action === '用过' || action === '用過' ? '使用' : action)
    .replace(/^(使用|开发|開發|设计|設計|负责|負責|研究|构建|構建|参与|參與)(?:了|过|過)/u, '$1')
    .replace(/([零〇一二两兩三四五六七八九十]{1,3})(?=\s*(?:年|个月|個月|月|周|週|天|小时|小時|分钟|分鐘|秒))/gu,
      (amount) => chineseQuantity(amount))
    .replace(/\d+(?:\.\d+)?(?=\s*(?:年|个月|個月|月|周|週|天|小时|小時|分钟|分鐘|秒))/gu, ' $& ')
    .replace(/(?:最多|不超过|不超過)\s*(?=\d)/gu, '<=')
    .replace(/(?:至少|不少于|不少於)\s*(?=\d)/gu, '>=')
    .replace(/(?:超过|超過|多于|多於)\s*(?=\d)/gu, '>')
    .replace(/(?:少于|少於|不到)\s*(?=\d)/gu, '<')
    .replace(/\p{Script=Han}/gu, ' $& ')
    .replace(/\b[a-z]+\b/g, (word) => NUMBER_WORDS.get(word) || word)
    .replace(/\b\d{1,3}(?:,\d{3})+\b/g, (number) => number.replaceAll(',', ''))
    .replace(/\b(?:my|our) (\d+(?:\.\d+)? (?:years?|months?|weeks?) as)\b/g, 'worked for $1')
    .replace(/\bmore than\s+|\bover\s+(?=\d)/g, ' >')
    .replace(/\bat least\s+|≥\s*/g, ' >=')
    .replace(/\b(?:less than|under)\s+|<\s+(?=\d)/g, ' <')
    .replace(/\bup to\s+|≤\s*/g, ' <=')
    .replace(/(\d+(?:\.\d+)?)\+(?!\+)/g, '>=$1')
    .replace(/([<>]=?)\s+(?=[+-]?\d)/g, '$1')
    .replace(/~\s*(?=\d)/g, 'approximately ')
    .replace(/\bpercent\b/g, '%');
  const tokens = cleaned.match(/(?:[<>]=?)?[+-]?\d+(?:[.]\d+)?|\.?[\p{L}\p{M}][\p{L}\p{M}\p{N}]*(?:\.[\p{L}\p{M}\p{N}]+)*(?:\+\+|#)?|[%$€£¥×]/gu) || [];
  return tokens.filter((token) => !OMIT_WORDS.has(token))
    .map((token) => WORD_ALIASES.get(token) || UNITS.get(token) || token);
}

function supportsClaim(context, quote, claim) {
  const claimWords = words(claim);
  const quoted = words(quote);
  const factWords = words(context);
  if (!claimWords.some((word) => /\p{L}/u.test(word)) ||
      CLAIM_FRAGMENT.test(claim) || CLAIM_FRAGMENT.test(claimWords.join(' '))) return false;
  // Reword or shorten from the beginning of the fact. Matching arbitrary
  // words inside it would lose qualifiers or turn another person's work into
  // the candidate's own.
  return claimWords.every((word, index) => quoted[index] === word && factWords[index] === word);
}

function completeClaim(claim) {
  return CLAIM_ACTION.test(words(claim).join(' ')) || CHINESE_ACTION.test(claim.replace(CHINESE_SUBJECT, ''));
}

function supportsSkill(context, quote, claim) {
  if (!SKILL_LABEL.test(claim)) return false;
  const label = words(claim);
  const affirmative = words(context);
  const quoted = words(quote);
  if (!label.length || label.length > 7 || label.some((term) => /^[<>+=-]?\d/.test(term))) return false;
  const containsLabel = (tokens) => tokens.some((_, start) =>
    label.every((term, offset) => tokens[start + offset] === term));
  if (!containsLabel(quoted) || !containsLabel(affirmative)) return false;
  if (affirmative.length === label.length || SKILL_LIST.test(context) || /^(?:技术技能|技術技能|技能)\s*[:：]/u.test(context)) return true;
  // A mere mention by a mentor, employer, or job posting is not personal use.
  return !/\b(?:colleagues?|mentors?|coworkers?|everyone else|other people|watched|read about|looking to learn)\b/i.test(context) &&
    (SKILL_USAGE.test(affirmative.join(' ')) || CHINESE_ACTION.test(context.replace(CHINESE_SUBJECT, '')));
}

function metricRewrite(metric, fact) {
  if (!metric || metric.sourceId !== fact.sourceId || typeof metric.quote !== 'string' ||
      !exactSpan(fact.quote, metric.quote)) return null;
  const { operation, from, to, unit } = metric;
  if (!['percent_decrease', 'percent_increase'].includes(operation) ||
      !Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to < 0 ||
      typeof unit !== 'string' || !/^[\p{L}]+$/u.test(unit)) return null;

  const ranges = [...metric.quote.matchAll(QUANTITY)];
  if (ranges.length !== 1) return null;
  const range = ranges[0];
  const normalizeUnit = (value) => UNITS.get(value.toLowerCase()) || value.toLowerCase();
  const actualUnit = normalizeUnit(range.groups.unit);
  if (Number(range.groups.from) !== from || Number(range.groups.to) !== to ||
      normalizeUnit(unit) !== actualUnit ||
      (range.groups.firstUnit && normalizeUnit(range.groups.firstUnit) !== actualUnit)) return null;

  const ratio = (operation === 'percent_decrease' ? from - to : to - from) / from * 100;
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 100_000 || Math.round(ratio) <= 0) return null;
  const label = Number.isInteger(ratio) ? '' : 'approximately ';
  const rewritten = metric.quote.slice(0, range.index) + `by ${label}${Math.round(ratio)}%` +
    metric.quote.slice(range.index + range[0].length);
  return fact.quote.replace(metric.quote, rewritten);
}

export function validateEditEvidence({ facts, sources, targetRoleId, operation, text, derivedMetric } = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4096 ||
      !Array.isArray(facts) || !facts.length || facts.length > 24 || !Array.isArray(sources) ||
      (targetRoleId !== undefined && targetRoleId !== null && (typeof targetRoleId !== 'string' || !targetRoleId))) {
    return 'The new wording needs a confirmed resume fact.';
  }
  const byId = new Map();
  for (const source of sources) {
    if (!source || typeof source.id !== 'string' || !source.id || typeof source.text !== 'string' ||
        !SOURCE_KINDS.has(source.kind) || byId.has(source.id)) return 'Could not verify the evidence sources.';
    byId.set(source.id, source);
  }
  const ranges = [];
  let usedDerivation = false;
  for (const fact of facts) {
    const source = byId.get(fact?.sourceId);
    if (!source) return 'A proposed claim has no confirmed evidence source.';
    if (targetRoleId && source.roleId !== targetRoleId) return 'The cited fact belongs to a different or unspecified role.';
    const quote = exactSpan(source.text, fact.quote);
    const claim = exactSpan(text, fact.claim);
    if (!quote || !claim || fact.quote.length > 4096 || fact.claim.length > 4096) {
      return 'A proposed claim could not be matched to its source or to the requested wording.';
    }
    const context = source.kind === 'user' ? userEvidenceText(source.text, quote) : sourceClause(source.text, quote);
    if (!context || UNSUPPORTED_CONTEXT.test(context)) return 'The cited wording does not establish an affirmative candidate fact.';
    if (operation === 'add_skills') {
      if (!supportsSkill(context, fact.quote, fact.claim)) return 'A proposed skill is not supported by the cited candidate fact.';
    } else if (!supportsClaim(context, fact.quote, fact.claim)) {
      const verified = metricRewrite(derivedMetric, fact);
      if (!verified || !supportsClaim(context.replace(fact.quote, verified), verified, fact.claim)) {
        return 'A proposed claim changes the cited fact, its scope, or its quantities.';
      }
      usedDerivation = true;
    }
    ranges.push({ ...claim, sourceId: source.id, claim: fact.claim });
  }

  if (derivedMetric && !usedDerivation) return 'The proposed calculation could not be verified against the cited figures.';
  let previous;
  for (const range of ranges.sort((left, right) => left.start - right.start)) {
    const gap = text.slice(previous?.end || 0, range.start);
    if (range.start < (previous?.end || 0) || !CONNECTORS_ONLY.test(gap)) {
      return 'Some of the new wording is missing its own supporting evidence.';
    }
    if (operation !== 'add_skills' && previous && previous.sourceId !== range.sourceId &&
        (!(SENTENCE_BREAK.test(previous.claim.slice(-1)) || SENTENCE_BREAK.test(gap)) ||
          !completeClaim(previous.claim) || !completeClaim(range.claim))) {
      return 'Facts from different sources need separate, complete statements.';
    }
    previous = range;
  }
  return CONNECTORS_ONLY.test(text.slice(previous.end)) ? null : 'Some of the new wording is missing its own supporting evidence.';
}
