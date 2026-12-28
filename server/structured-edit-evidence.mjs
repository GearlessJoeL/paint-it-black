const SOURCE_KINDS = new Set(['user', 'resume', 'experience']);
const CLAUSE_BREAK = /[.!?]\s+|[。！？；]\s*|[\r\n;]+|(?:,\s*|\s+)(?:but|however)\s+|(?:,\s*(?:and\s+)?|\s+(?:and|then)\s+)(?=(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:add|include|mention|highlight|put|claim|say|rewrite|change|fix|insert|append)\b)|[，,]\s*(?=(?:请|請)?(?:帮我|幫我|把|加到|添加|放到|写进|寫進|写入))/giu;

// Precise phrase-level guards: block genuine negation, fabrication, hypothetical/unstarted work,
// third-party attribution, and JD-requirement framing without penalizing technical phrases like
// "without manual intervention", "no downtime", or "if a pod fails".
const FABRICATION_CONTEXT = /\b(?:pretend|invent|fabricat\w*|make up|as if|hypothetically?|(?:claim|say|imply|assert)\s+(?:that\s+)?(?:i|we))\b|假装|假裝|捏造|编造|編造|虚构|虛構|假设我|假設我/iu;
const NEGATED_CONTEXT = /\b(?:i|we)\s+(?:do\s+not|don['’]t|did\s+not|didn['’]t|have\s+not|haven['’]t|had\s+not|hadn['’]t|never|cannot|can['’]t|couldn['’]t|wouldn['’]t)\s+\p{L}|\b(?:never\s+used|not\s+familiar\s+with|unfamiliar\s+with|no\s+experience\s+(?:with|in)|not\s+sure)\b|我(?:没有|沒有|没|沒|未曾|从未|從未|不曾)(?:使用|用过|用過|做过|做過|接触|接觸|学过|學過)/iu;
const ASPIRATIONAL_CONTEXT = /\b(?:i|we)\s+(?:might|may|could|would|plan(?:ned)?\s+to|hope[ds]?\s+to|want(?:ed)?\s+to|intend(?:ed)?\s+to|am\s+going\s+to|are\s+going\s+to)\s+(?:use|learn|try|build|work|start|get|include|have)\b|\b(?:after|when)\s+(?:i|we)\s+(?:learn|try|get|start|finish)\b|\b(?:my|our)\s+future\s+experience\b|\b(?:maybe|possibly)\b|我(?:计划|計劃|打算|准备|準備|希望|想要)(?:学习|學習|使用|做|参与|參與)|可能会|可能會|假设|假設/iu;
const THIRD_PARTY_CONTEXT = /\b(?:my|our)\s+(?:mentor|manager|teammate|colleague|coworker|boss|professor|advisor|friend)\s+\p{L}|\b(?:everyone\s+else|other\s+people|outside\s+vendor|at\s+another\s+employer)\b/iu;
const JD_FRAMING_CONTEXT = /\b(?:required|preferred|expected)\s+(?:by|for|in)\s+(?:the|this)\s+(?:job|role|posting|description)\b|\bfrom\s+(?:the|this)\s+(?:job|role)\s+(?:posting|description)\b|\b(?:the|this)\s+(?:job|role)\s+(?:posting|description)\b/iu;
const PASSIVE_EXTERNAL = /^[\p{L}\p{M}-]+\s+by\s+(?:an?\s+)?(?:outside|external|third[- ]party|another|other)\b/iu;
const INTERROGATIVE_START = /^(?:can|could|should|would|did|do|have|may|are|is|was|were)\s+(?:i|we|you)\b/i;
const PASSIVE_SKILL_EXPOSURE = /\b(?:watched|read\s+about|saw|heard\s+(?:of|about)|videos?|tutorials?|articles?|blogs?|courses?)\b|看过|看過|听说|聽說|视频|視頻|教程|文章|博客/iu;
const DECREASE_WORDS = /\b(?:reduc\w*|decreas\w*|cut|lower\w*|shorten\w*|drop\w*|sav\w*|faster|down\s+by)\b|降低|减少|減少|缩短|縮短|下降|节省|節省/iu;
const INCREASE_WORDS = /\b(?:increas\w*|grew|grow\w*|rais\w*|boost\w*|expand\w*|higher|up\s+by)\b|增加|提高|提升|增长|增長|上升/iu;

const REQUEST = /^(?:please\s+)?(?:(?:i|we)\s+(?:wanna|want to|would like to|need to)\s+|(?:i|we)['’]d like to\s+|(?:can|could|would|will) you\s+)?(?:please\s+)?(?:add|include|mention|incorporate|highlight|emphasize|put|work)\s+/i;
const CHINESE_REQUEST = /^(?:请|請)?(?:帮我|幫我)?(?:添加|加上|加入|写入|寫入|放到|补充|補充|写进|寫進)/u;
const OWNED_FACT = /^(?:my|our)\s+(?:(?:[\p{L}\p{N}.+\-]+\s+){0,8}(?:experience|role|work|research|projects?|publications?|papers?|skills?|certifications?|training|credentials?|assistantship|internship|fellowship)\b|(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:years?|months?|weeks?)\s+as\b)/iu;
const EDIT_DESTINATION = /\s+(?:to|in|into|under)\s+(?:the\s+|my\s+|our\s+)?(?:professional\s+|technical\s+)?(?:highlights|summary|skills)\b/i;
const OVERVIEW_DESTINATION = /\s+(?:to|in|into|under)\s+(?:the\s+|my\s+|our\s+)?(?:professional\s+)?(?:highlights|summary)\b/i;
const IMPLICIT_TENURE = /^(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:years?|months?|weeks?)\s+of\s+(?:[\p{L}][\p{L}-]*\s+){1,6}experience\b/iu;
const REQUIRED_QUALIFICATION = /\b(?:required|preferred|expected)\b|\b(?:the|this) (?:job|role|posting|description)\b/i;
const CONDITIONAL_SKILLS = /\b(?:unfamiliar with|new to|not sure|(?:when|after) (?:i|we) (?:learn|try|get|start|finish))\b/i;

const WORD_EDGE = /[\p{L}\p{M}\p{N}+#]/u;
const HAN = /\p{Script=Han}/u;
const CONNECTORS_ONLY = /^(?:[\s,.;:!?，、。！？；()&—–]|\band\b|和|及)*$/iu;
const SENTENCE_BREAK = /[.!?;。！？；]/u;
const COORDINATING_GAP = /^\s*[,，、]?\s*(?:and\b|和|及)?\s*$/iu;
const COORDINATING_PREFIX = /^(?:and\s+|[和及]\s*)/iu;
const TRAILING_COMMA = /[,，、]$/u;
const CLAIM_FRAGMENT = /^(?:[<>+=-]?\d|(?:about|approximately|as|at least|by|for|from|in|of|over|roughly|since|to|using|with|duration|years?|months?|weeks?|days?|hours?|minutes?|seconds?)\b|为期|為期|超过|超過|至少|约|約)/iu;
const CHINESE_ACTION = /(?:使用|用过|用過|用|开发|開發|设计|設計|负责|負責|担任|擔任|从事|從事|参与|參與|研究|构建|構建|建立|完成|领导|領導|维护|維護|实现|實現|发表|發表|获得|獲得|改善|提高|降低|缩短|縮短|工作|学习|學習|监控|監控|搭建|部署)/u;

const SKILL_LABEL = /^[\p{L}\p{M}\p{N}./+#() -]{1,80}$/u;
const SKILL_QUALIFIER = /\b(?:all|required|desired|preferred|skills?|tools?|qualifications?|required by|from|advanced|basic|beginner|expert|senior|junior|proficiency|level|years?|months?|weeks?)\b/i;
const PERSONAL_SKILL_DESTINATION = /^(.+?)\s+(?:to|in|into|under)\s+(?:my|our)\s+(?:technical\s+)?skills(?:\s+section)?[.!]?$/i;
const NAMED_SKILL_DESTINATION = /^(.+?)\s+(?:to|in|into|under)\s+(?:the\s+)?(?:[\p{L}\p{N}&/+ -]{1,80}\s+)?skills(?:\s+(?:section|list))?[.!]?$/iu;
const PERSONAL_SKILLS = /^(?:my|our)\s+(?:technical\s+)?skills\s*(?::|\b(?:are|include)\b)\s*/i;
const SKILL_LIST = /^\s*(?:technical skills|skills|languages|programming languages|tools|frameworks|libraries|databases|platforms)\s*:/i;

const CHINESE_DIGITS = '零一二三四五六七八九';
const DURATION_UNIT = '(?:years?|yrs?|months?|weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)';
const SMALL_NUMBER_WORDS = new Map([
  ['zero', 0], ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5],
  ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10],
  ['eleven', 11], ['twelve', 12], ['thirteen', 13], ['fourteen', 14], ['fifteen', 15],
  ['sixteen', 16], ['seventeen', 17], ['eighteen', 18], ['nineteen', 19],
]);
const TENS_WORDS = new Map([
  ['twenty', 20], ['thirty', 30], ['forty', 40], ['fifty', 50],
  ['sixty', 60], ['seventy', 70], ['eighty', 80], ['ninety', 90],
]);
const TWO_TO_NINETEEN = [...SMALL_NUMBER_WORDS.keys()].slice(2);
const NUMBER_WORD_PATTERN = new RegExp(
  `\\b(?:(${TWO_TO_NINETEEN.join('|')}|(?:${[...TENS_WORDS.keys()].join('|')})(?:[ -](?:${[...SMALL_NUMBER_WORDS.keys()].slice(1, 10).join('|')}))?)|(one)(?=\\s+(?:${DURATION_UNIT}|percent|%|×|x\\b|times|person|cluster|table|service|engineer|team|project|system|year|month|week|day|hour|minute|second))|(zero)(?=\\s+(?:${DURATION_UNIT}|percent|%|×|x\\b|times|[a-z]{2,}s\\b)))\\b`,
  'gi',
);
const UNITS = new Map([
  ['ms', 'millisecond'], ['millisecond', 'millisecond'], ['milliseconds', 'millisecond'],
  ['s', 'second'], ['sec', 'second'], ['secs', 'second'], ['second', 'second'], ['seconds', 'second'], ['秒', 'second'],
  ['min', 'minute'], ['mins', 'minute'], ['minute', 'minute'], ['minutes', 'minute'], ['分钟', 'minute'], ['分鐘', 'minute'],
  ['hr', 'hour'], ['hrs', 'hour'], ['hour', 'hour'], ['hours', 'hour'], ['小时', 'hour'], ['小時', 'hour'],
  ['day', 'day'], ['days', 'day'], ['天', 'day'],
  ['week', 'week'], ['weeks', 'week'], ['wk', 'week'], ['wks', 'week'], ['周', 'week'], ['週', 'week'],
  ['month', 'month'], ['months', 'month'], ['mo', 'month'], ['mos', 'month'], ['个月', 'month'], ['個月', 'month'], ['月', 'month'],
  ['yr', 'year'], ['yrs', 'year'], ['year', 'year'], ['years', 'year'], ['年', 'year'],
  ['percent', '%'], ['%', '%'], ['x', '×'], ['×', '×'],
]);
const QUANTITY = /\b(?<lead>from)\s+(?<from>\d+(?:\.\d+)?)(?:\s+(?<firstUnit>[\p{L}]+))?\s+(?:(?:down|up)\s+)?to\s+(?<to>\d+(?:\.\d+)?)\s+(?<unit>[\p{L}]+)\b/giu;
const EVIDENCE_SCOPE = /\b(?:proof.of.concept|prototype|coursework|tutorial|simulation|test(?:ing)? environment|demo(?:nstration)?|internship|fellowship|volunteer|only|solely|jointly|co.authored|co.built|co.developed)\b/giu;
const SCOPE_WORDS = new Set(['primarily', 'mainly']);

// Small convenience normalizer for common abbreviations/full-name pairs so
// everyday tech shorthand (like k8s -> Kubernetes) auto-applies without review.
const TECH_ALIASES = new Map([
  ['k8s', 'kubernetes'],
  ['kubernetes', 'kubernetes'],
  ['js', 'javascript'],
  ['javascript', 'javascript'],
  ['ts', 'typescript'],
  ['typescript', 'typescript'],
  ['py', 'python'],
  ['python', 'python'],
  ['postgres', 'postgresql'],
  ['postgresql', 'postgresql'],
  ['tf', 'terraform'],
  ['terraform', 'terraform'],
  ['dynamodb', 'dynamodb'],
  ['cnns', 'cnn'],
  ['cnn', 'cnn'],
  ['apis', 'api'],
  ['api', 'api'],
  ['assistantship', 'assistant'],
  ['internship', 'intern'],
  ['fellowship', 'fellow'],
]);
const CLOUD_VENDOR_PREFIXES = new Set(['amazon', 'aws', 'google', 'gcp', 'azure', 'microsoft']);
const SENIORITY_OR_ENV = new Set([
  'senior', 'principal', 'staff', 'director', 'chief', 'head', 'lead', 'production', 'enterprise', 'expert',
]);
const COMMON_PROPER_STOPWORDS = new Set([
  'i', 'we', 'a', 'an', 'the', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'by', 'of', 'with', 'using', 'from',
  'as', 'into', 'over', 'under', 'about', 'approximately', 'new', 'various', 'different', 'existing',
  'monitored', 'initialized', 'built', 'used', 'developed', 'created', 'wrote', 'authored', 'reduced', 'improved',
  'increased', 'worked', 'served', 'managed', 'deployed', 'maintained', 'configured', 'automated', 'analyzed',
  'implemented', 'designed', 'integrated', 'migrated', 'provisioned', 'tested', 'validated', 'reviewed',
]);
const EQUIV_FILLER = new Set([
  'a', 'an', 'the', 'i', 'we', 'my', 'our', 'in', 'on', 'at', 'to', 'for', 'of', 'by', 'with', 'using',
  'and', 'or', 'that', 'which', 'as', 'into', 'order', 'different', 'various', 'also', 'actually',
  'primarily', 'mainly', 'experience', 'please', 'add', 'this', 'resume',
  '我', '们', '們', '的', '了', '着', '过', '過', '把', '将', '將', '并', '並', '与', '與', '和', '曾', '经', '經', '已',
]);
const SAFE_VERB_SYNONYMS = new Map([
  ['authored', 'write'], ['wrote', 'write'], ['write', 'write'], ['writes', 'write'],
  ['built', 'build'], ['build', 'build'], ['builds', 'build'],
  ['developed', 'build'], ['develop', 'build'], ['develops', 'build'],
  ['created', 'create'], ['create', 'create'], ['creates', 'create'],
  ['working', 'work'], ['worked', 'work'], ['work', 'work'], ['works', 'work'],
  ['organized', 'organize'], ['organise', 'organize'], ['organised', 'organize'],
  ['optimized', 'optimize'], ['optimise', 'optimize'], ['optimised', 'optimize'],
  ['analyzed', 'analyze'], ['analyse', 'analyze'], ['analysed', 'analyze'],
  ['led', 'lead'], ['lead', 'lead'], ['leads', 'lead'],
  ['cut', 'reduce'], ['reduced', 'reduce'], ['decreased', 'reduce'],
  ['made', 'make'], ['did', 'do'], ['ran', 'run'], ['kept', 'keep'],
  ['about', 'approximately'], ['roughly', 'approximately'],
  ['without', 'no'], ['zero', 'no'], ['when', 'if'],
]);
const RESPONSIBILITY_MODIFIERS = new Set([
  'assisted', 'helped', 'supported', 'observed', 'shadowed', 'participated',
  '协', '助', '参', '与', '配', '合', '辅',
]);
const COMPRESSION_FILLER = new Set(['primarily', 'mainly', 'experience']);
const OBJECT_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'with', 'in', 'on', 'at', 'by', 'new', 'more', 'than', 'over',
  '个', '张', '台', '套', '名', '次', '项', '家', '组', '种', '和', '与', '及',
]);
const WORD_TOKEN = /\.[\p{L}\p{N}]+|[\p{L}\p{M}][\p{L}\p{M}\p{N}_-]*(?:\.[\p{L}\p{M}\p{N}_-]+)*(?:\+\+|#)?/gu;

function exactSpan(text, snippet) {
  if (typeof snippet !== 'string' || !snippet.trim() || snippet !== snippet.trim()) return null;
  const start = text.indexOf(snippet);
  if (start < 0 || text.indexOf(snippet, start + 1) !== -1) return null;
  const end = start + snippet.length;
  const adjacent = (left, right) => WORD_EDGE.test(left || '') && WORD_EDGE.test(right || '') && !HAN.test(left + right);
  if (adjacent(text[start - 1], snippet[0]) || adjacent(text[end], snippet.at(-1))) return null;
  return { start, end };
}

function findSourceSpans(text, snippet) {
  const unique = exactSpan(text, snippet);
  if (unique) return [unique];
  if (typeof snippet !== 'string' || !snippet.trim() || snippet !== snippet.trim()) return [];
  const adjacent = (left, right) => WORD_EDGE.test(left || '') && WORD_EDGE.test(right || '') && !HAN.test(left + right);
  const spans = [];
  let fromIndex = 0;
  while (fromIndex <= text.length - snippet.length) {
    const start = text.indexOf(snippet, fromIndex);
    if (start < 0) break;
    const end = start + snippet.length;
    if (!adjacent(text[start - 1], snippet[0]) && !adjacent(text[end], snippet.at(-1))) {
      spans.push({ start, end });
    }
    fromIndex = start + 1;
  }
  return spans;
}

function* clauseSpans(text) {
  let start = 0;
  for (const delimiter of text.matchAll(CLAUSE_BREAK)) {
    yield { start, end: delimiter.index + 1, separator: delimiter[0] };
    start = delimiter.index + delimiter[0].length;
  }
  if (start < text.length) yield { start, end: text.length, separator: '' };
}

function sourceClause(text, span) {
  for (const { start, end } of clauseSpans(text)) {
    if (start <= span.start && span.end <= end) return text.slice(start, end).trim();
  }
  return '';
}

function hasUnsupportedContext(text) {
  return FABRICATION_CONTEXT.test(text) || NEGATED_CONTEXT.test(text) ||
    ASPIRATIONAL_CONTEXT.test(text) || THIRD_PARTY_CONTEXT.test(text) ||
    JD_FRAMING_CONTEXT.test(text) || PASSIVE_EXTERNAL.test(text);
}

function isUnsupportedUserClause(clause, { allowOwnedRequest = true } = {}) {
  const trimmed = clause.trim();
  if (!trimmed) return true;
  if (/[?？]$/.test(trimmed) || INTERROGATIVE_START.test(trimmed)) return true;
  if (CHINESE_REQUEST.test(trimmed)) return true;
  const afterRequest = trimmed.replace(REQUEST, '');
  if (afterRequest !== trimmed) {
    if (!allowOwnedRequest) return true;
    const owned = OWNED_FACT.test(afterRequest);
    const statedTenure = IMPLICIT_TENURE.test(afterRequest) && OVERVIEW_DESTINATION.test(afterRequest);
    if (!owned && !statedTenure) return true;
    const body = afterRequest.split(EDIT_DESTINATION, 1)[0];
    return hasUnsupportedContext(body) || (statedTenure && (REQUIRED_QUALIFICATION.test(body) || hasUnsupportedContext(trimmed.replace(REQUEST, ''))));
  }
  return hasUnsupportedContext(trimmed);
}

function userEvidencePassages(source, span) {
  const passages = [];
  for (const { start, end } of clauseSpans(source)) {
    if (start >= span.end) break;
    if (end <= span.start) continue;
    const rawClause = source.slice(start, end).trim();
    if (isUnsupportedUserClause(rawClause)) return [];
    const afterRequest = rawClause.replace(REQUEST, '');
    const context = afterRequest !== rawClause ? afterRequest.split(EDIT_DESTINATION, 1)[0] : rawClause;
    const quote = source.slice(Math.max(start, span.start), Math.min(end, span.end)).trim();
    if (quote && context.includes(quote)) passages.push({ context, quote });
  }
  return passages;
}

function listedSkillClaims(source, span, destinationPattern = PERSONAL_SKILL_DESTINATION) {
  const clause = sourceClause(source, span);
  const request = clause.match(REQUEST);
  const destination = request && destinationPattern.exec(clause.slice(request[0].length));
  const reported = clause.match(PERSONAL_SKILLS);
  if (destination && OWNED_FACT.test(destination[1])) return null;
  const text = destination?.[1] || (reported && clause.slice(reported[0].length).replace(/[.!]$/, ''));
  if (!text) return null;
  const sourceContext = source.replace(REQUEST, '');
  if (hasUnsupportedContext(sourceContext) || REQUIRED_QUALIFICATION.test(sourceContext) ||
      CONDITIONAL_SKILLS.test(sourceContext)) return [];
  const labels = text.split(/\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+/i).map((label) => label.trim());
  if (labels.some((label) => !SKILL_LABEL.test(label) || !/\p{L}/u.test(label) ||
      /\b(?:19|20)\d{2}\b/.test(label) || SKILL_QUALIFIER.test(label))) return [];
  return labels;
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
    const digit = CHINESE_DIGITS.indexOf(value);
    if (digit >= 0) return String(digit);
  }
  return raw;
}

function normalizeTextForQuantities(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/\\(?:textbf|textit|textnormal|texttt|emph|underline)(?=\s*\{)/g, '')
    .replace(/\\times\b/g, '×')
    .replace(/\\([%&#_$])/g, '$1')
    .replace(/[{}~]/g, (ch) => (ch === '~' ? ' approximately ' : ''))
    .replace(/(\d)[-‐‑](?=(?:years?|yrs?|months?|weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\b)/gi, '$1 ')
    .replace(NUMBER_WORD_PATTERN, (raw) => {
      const [first, second] = raw.toLowerCase().split(/[ -]/);
      if (SMALL_NUMBER_WORDS.has(first)) return String(SMALL_NUMBER_WORDS.get(first));
      return String((TENS_WORDS.get(first) || 0) + (second ? (SMALL_NUMBER_WORDS.get(second) || 0) : 0));
    })
    .replace(/([零〇一二两兩三四五六七八九十]{1,3})(?=\s*(?:年|个月|個月|月|周|週|天|小时|小時|分钟|分鐘|秒|个|张|台|套|名|次|项|家|组|种))/gu,
      (_, amount) => ` ${chineseQuantity(amount)} `)
    .replace(/\b\d{1,3}(?:,\d{3})+\b/g, (number) => number.replaceAll(',', ''))
    .replace(/(?:最多|不超过|不超過)\s*(?=\d)/gu, '<= ')
    .replace(/(?:至少|不少于|不少於)\s*(?=\d)/gu, '>= ')
    .replace(/(?:超过|超過|多于|多於)\s*(?=\d)/gu, '> ')
    .replace(/(?:少于|少於|不到)\s*(?=\d)/gu, '< ')
    .replace(/\b(?:more than|over)\s+(?=\d)/g, '> ')
    .replace(/\b(?:at least)\s+|≥\s*/g, '>= ')
    .replace(/\b(?:less than|under)\s+/g, '< ')
    .replace(/\b(?:up to)\s+|≤\s*/g, '<= ')
    .replace(/\b(?:about|approximately|roughly)\s+|约\s*/gu, '~ ')
    .replace(/(\d+(?:\.\d+)?)\+(?!\+)/g, '>= $1')
    .replace(/\bpercent\b/g, '%');
}

function stemObjectWord(word) {
  if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y';
  if (word.endsWith('ses') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  return word;
}

const METRIC_ANCHOR_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'with', 'in', 'on', 'at', 'by', 'from', 'as', 'into',
  'about', 'approximately', 'roughly', 'over', 'under', 'more', 'less', 'than', 'up', 'down',
  'reduced', 'reduce', 'decreased', 'decrease', 'cut', 'lowered', 'shortened', 'improved', 'increased', 'increase',
  'boosted', 'raised', 'grew', 'saved', 'achieved', 'reached', 'maintained', 'handled', 'used', 'built',
  '降低', '减少', '缩短', '下降', '提高', '提升', '增加', '增长', '使', '将', '把', '了', '约', '达', '到',
]);
const DIRECTION_ENTITY_STOPWORDS = new Set(['the', 'a', 'an', 'my', 'our', 'new', 'old', 'all', 'its', 'their', 'this', 'that']);

function normalizeDirectionEndpoint(raw) {
  const quantities = extractQuantities(raw);
  if (quantities.length === 1) return `qty:${quantities[0]}`;
  const tokens = tokenizeWords(raw).map(canonicalToken).filter((t) => !DIRECTION_ENTITY_STOPWORDS.has(t));
  if (!tokens.length) return '';
  return `ent:${tokens.map(stemEquivToken).join(' ')}`;
}

function extractDirectionalPairs(text) {
  const normalized = normalizeTextForQuantities(text);
  const pairs = [];
  const qtyToken = '(?:[<>]=?|~)?\\s*(?:[$€£¥])?[+-]?\\d+(?:\\.\\d+)?(?:\\s*(?:%|×|milliseconds?|ms|seconds?|secs?|sec|minutes?|mins?|min|hours?|hrs?|hr|days?|weeks?|months?|years?|yrs?|yr|年|个月|月|周|天|小时|分钟|秒))?';
  const qtyArrow = new RegExp(`(${qtyToken})\\s*(?:->|→|=>|至|到)\\s*(${qtyToken})`, 'giu');
  const qtyFromTo = new RegExp(`(?:\\bfrom\\s+|从\\s*)(${qtyToken})\\s*(?:(?:down|up)\\s+to\\s+|to\\s+|降到|降至|降低到|升到|提升到|提高到|减少到|缩短到|增加到|到|至)(${qtyToken})`, 'giu');
  const entArrow = /([a-z][a-z0-9.+#-]{1,30})\s*(?:->|→|=>)\s*([a-z][a-z0-9.+#-]{1,30})/giu;
  const entFromTo = /\bfrom\s+([a-z][a-z0-9.+#-]{1,30})\s+to\s+([a-z][a-z0-9.+#-]{1,30})\b/giu;
  const zhEntFromTo = /从\s*([a-z0-9.+#-]+|[\p{Script=Han}]{2,10})\s*(?:迁移到|切换到|升级到|转换到)\s*([a-z0-9.+#-]+|[\p{Script=Han}]{2,10})/giu;

  for (const pattern of [qtyFromTo, qtyArrow]) {
    for (const match of normalized.matchAll(pattern)) {
      const from = normalizeDirectionEndpoint(match[1]);
      const to = normalizeDirectionEndpoint(match[2]);
      if (from && to && from !== to) pairs.push({ from, to });
    }
  }
  for (const pattern of [entArrow, entFromTo, zhEntFromTo]) {
    for (const match of normalized.matchAll(pattern)) {
      const from = normalizeDirectionEndpoint(match[1]);
      const to = normalizeDirectionEndpoint(match[2]);
      if (from && to && from !== to && !from.startsWith('qty:') && !to.startsWith('qty:')) {
        pairs.push({ from, to });
      }
    }
  }
  return pairs;
}

function hasDirectionConflict(sourceText, claimText) {
  const sourcePairs = extractDirectionalPairs(sourceText);
  const claimPairs = extractDirectionalPairs(claimText);
  if (!claimPairs.length) return false;
  for (const cp of claimPairs) {
    const exact = sourcePairs.some((sp) => sp.from === cp.from && sp.to === cp.to);
    if (exact) continue;
    const reversed = sourcePairs.some((sp) => sp.from === cp.to && sp.to === cp.from);
    if (reversed) return true;
    // Also reject any directional transition whose endpoints exist in source in the opposite order.
    if (sourcePairs.length && sourcePairs.some((sp) =>
      (sp.from === cp.to || sp.to === cp.from) && !(sp.from === cp.from && sp.to === cp.to))) {
      return true;
    }
  }
  return false;
}

function extractQuantityEntries(text, { splitCountContext = false } = {}) {
  const visible = normalizeTextForQuantities(text);
  const pattern = /(?<![\p{L}\p{N}.,])([<>]=?|~)?\s*([$€£¥])?([+-]?\d+(?:\.\d+)?)(?:(?:\s*(%|×|x\b|milliseconds?\b|ms\b|seconds?\b|secs?\b|sec\b|minutes?\b|mins?\b|min\b|hours?\b|hrs?\b|hr\b|days?\b|weeks?\b|wks?\b|wk\b|months?\b|mos?\b|mo\b|years?\b|yrs?\b|yr\b|年|个月|個月|月|周|週|天|小时|小時|分钟|分鐘|秒))|([a-z]+))?(?![\p{L}\p{N}]|[.,]\d)/giu;
  const items = [...visible.matchAll(pattern)].map((match) => {
    const [, bound = '', currency = '', raw, unit = '', attached = ''] = match;
    const suffix = (unit || attached || '').toLowerCase();
    return {
      bound,
      value: currency + Number(raw),
      unit: UNITS.get(suffix) || suffix,
      start: match.index,
      end: match.index + match[0].length,
    };
  });
  return items.map((item, index) => {
    const prev = items[index - 1];
    const next = items[index + 1];
    const range = next && /^(?:\s+(?:to|and)\s+|\s*[-–—至到]+\s*)$/u.test(visible.slice(item.end, next.start));
    const unit = item.unit || (range ? next.unit : '');
    const qty = `${item.bound}${item.value}${unit ? ' ' + unit : ''}`;
    let objectWords = [];
    let metricAnchors = [];
    if (!unit) {
      const stopIndex = Math.min(next ? next.start : visible.length, item.end + 48);
      const boundary = splitCountContext
        ? /[,.;!?，。！？；]|\b(?:and|or|with|using|through|at|for|in|on|during|by|from|before|after)\b/iu
        : /[,.;!?，。！？；]/u;
      const afterSlice = visible.slice(item.end, stopIndex).split(boundary, 1)[0];
      const wordsAfter = (afterSlice.replace(/\p{Script=Han}/gu, ' $& ').match(/[a-z]{2,}|\p{Script=Han}/gu) || [])
        .filter((w) => !OBJECT_STOPWORDS.has(w))
        .map(stemObjectWord);
      objectWords = wordsAfter.slice(0, 3);
    } else if (unit === '%' || unit === '×') {
      const startIndex = Math.max(prev ? prev.end : 0, item.start - 56);
      const beforeSlice = visible.slice(startIndex, item.start).split(/[,.;!?，。！？；]|\band\b|并|和/i).at(-1) || '';
      const stopIndex = Math.min(next ? next.start : visible.length, item.end + 36);
      const afterSlice = visible.slice(item.end, stopIndex).split(/[,.;!?，。！？；]|\band\b|并|和/i, 1)[0] || '';
      const rawAnchors = `${beforeSlice} ${afterSlice}`
        .replace(/\p{Script=Han}/gu, ' $& ')
        .match(/[a-z]{3,}|\p{Script=Han}/gu) || [];
      metricAnchors = [...new Set(rawAnchors.filter((w) => !METRIC_ANCHOR_STOPWORDS.has(w)).map(stemObjectWord))];
    }
    return { qty, objectWords, metricAnchors };
  });
}

function extractQuantities(text) {
  return extractQuantityEntries(text).map(({ qty }) => qty);
}

// Default chat permits uncited polishing. Even then, a new measurement must
// appear in candidate evidence, never just the posting or writing preferences.
export function hasUnsupportedChatMeasurement(text, sources, roleId) {
  const quantities = value => extractQuantities(normalizeExperienceMeasurements(value)
    .replace(/\p{Script=Han}+/gu, ' $& '));
  const missing = new Set(quantities(text));
  for (const source of sources) {
    if (!missing.size) break;
    if (roleId && source.roleId && source.roleId !== roleId) continue;
    for (const part of source.rolePassages || [source]) {
      if (roleId && part.roleId && part.roleId !== roleId) continue;
      if (source.kind === 'user' && hasUnsupportedContext(part.text)) continue;
      for (const quantity of quantities(part.text)) missing.delete(quantity);
    }
  }
  return missing.size > 0;
}

function canonicalToken(token) {
  const lower = token.toLowerCase();
  return TECH_ALIASES.get(lower) || lower;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const nextDiag = prev[j];
      prev[j] = a[i - 1] === b[j - 1]
        ? diag
        : 1 + Math.min(diag, prev[j], prev[j - 1]);
      diag = nextDiag;
    }
  }
  return prev[b.length];
}

function tokenizeWords(text) {
  return String(text ?? '').normalize('NFKC')
    .replace(/\\(?:textbf|textit|textnormal|texttt|emph|underline)(?=\s*\{)/g, '')
    .replace(/\\([%&#_$])/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\p{Script=Han}/gu, ' $& ')
    .match(WORD_TOKEN) || [];
}

function extractHighSignalTerms(text) {
  const raw = String(text ?? '').normalize('NFKC')
    .replace(/\\(?:textbf|textit|textnormal|texttt|emph|underline)(?=\s*\{)/g, '')
    .replace(/\\([%&#_$])/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\p{Script=Han}/gu, ' $& ');
  const tokens = [];
  const matches = [...raw.matchAll(WORD_TOKEN)];
  for (const match of matches) {
    const token = match[0];
    const lower = token.toLowerCase();
    if (COMMON_PROPER_STOPWORDS.has(lower)) continue;
    const before = raw.slice(0, match.index);
    const sentenceStart = !before.trim() || /[.!?;:\n]\s*$/u.test(before);
    const isAcronym = /^[A-Z][A-Z\d]{1,8}$/.test(token);
    const isCamelOrTech = /[a-z][A-Z]|\+\+|#|^\.[A-Za-z]|\.[A-Za-z]{2,}$/.test(token);
    const isProper = /^[A-Z][a-z]/.test(token) && !sentenceStart;
    const isSeniority = SENIORITY_OR_ENV.has(lower);
    if (isAcronym || isCamelOrTech || isProper || isSeniority) {
      tokens.push({ token, lower, canonical: canonicalToken(token), isSeniority });
    }
  }
  return tokens;
}

function unseenHighSignalTerms(sourceText, claimText) {
  const sourceTokens = tokenizeWords(sourceText).map(canonicalToken);
  const sourceSet = new Set(sourceTokens);
  const claimTerms = extractHighSignalTerms(claimText);
  const unseen = [];
  for (let i = 0; i < claimTerms.length; i += 1) {
    const { token, lower, canonical, isSeniority } = claimTerms[i];
    if (sourceSet.has(canonical) || sourceSet.has(lower)) continue;
    // Allow "Amazon DynamoDB" / "AWS DynamoDB" when the service name itself ("DynamoDB") is in source.
    if (CLOUD_VENDOR_PREFIXES.has(lower) && claimTerms[i + 1] && sourceSet.has(claimTerms[i + 1].canonical)) {
      continue;
    }
    if (!isSeniority && canonical.length >= 5 &&
        sourceTokens.some((src) => src.length >= 5 && levenshtein(src, canonical) <= 2)) {
      continue;
    }
    unseen.push(token);
  }
  return [...new Set(unseen)];
}

function stemEquivToken(token) {
  const lower = canonicalToken(token);
  if (SAFE_VERB_SYNONYMS.has(lower)) return SAFE_VERB_SYNONYMS.get(lower);
  if (HAN.test(lower)) return lower;
  if (lower.length > 5 && lower.endsWith('ied')) return lower.slice(0, -3) + 'y';
  if (lower.length > 4 && lower.endsWith('ed')) return lower.slice(0, -2);
  if (lower.length > 5 && lower.endsWith('ing')) return lower.slice(0, -3);
  if (lower.length > 4 && lower.endsWith('es')) return lower.slice(0, -2);
  if (lower.length > 3 && lower.endsWith('s') && !lower.endsWith('ss')) return lower.slice(0, -1);
  return lower;
}

function equivalenceTokens(text, { stripRolePrefix = false, preserveCompressionScope = false } = {}) {
  let cleaned = normalizeTextForQuantities(text);
  if (stripRolePrefix) {
    cleaned = cleaned
      .replace(/^(?:(?:yes|sure|actually|also)[,:]?\s+)+/i, '')
      .replace(/^(?:at|in|for|on)\s+[^,:]+,\s*/i, '')
      .replace(/^[\p{L}\p{N} &.'-]{2,40}:\s*/u, '');
  }
  // Normalize "used <tool> to <verb> ..." -> "<tool> <verb> ..." so tool-action recasting is symmetric.
  cleaned = cleaned.replace(/^(?:(?:i|we)\s+)?used?\s+(.+?)\s+to\s+([a-z]{3,})\b/i, '$1 $2');
  const rawTokens = tokenizeWords(cleaned).map((t) => canonicalToken(t));
  const tokens = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i];
    if (EQUIV_FILLER.has(token) && !(preserveCompressionScope && COMPRESSION_FILLER.has(token))) continue;
    if (CLOUD_VENDOR_PREFIXES.has(token) && rawTokens[i + 1] && TECH_ALIASES.has(rawTokens[i + 1])) {
      continue;
    }
    tokens.push(stemEquivToken(token));
  }
  return tokens;
}

function equivTokenMatches(token, candidates) {
  return candidates.some((cand) => cand === token ||
    (cand.length >= 4 && token.length >= 4 && (cand.startsWith(token) || token.startsWith(cand))) ||
    (cand.length >= 5 && token.length >= 5 && levenshtein(cand, token) <= 2));
}

function isProvablyEquivalentClaim(context, quote, claim, sourceKind = 'user') {
  if (HAN.test(quote) !== HAN.test(claim)) return false;
  const combinedSource = `${context} ${quote}`;
  if (unseenHighSignalTerms(combinedSource, claim).length > 0) return false;

  const quoteTokens = equivalenceTokens(quote, { stripRolePrefix: true });
  const sourceTokens = equivalenceTokens(combinedSource, { stripRolePrefix: true });
  const claimTokens = equivalenceTokens(claim);
  if (!claimTokens.length || !quoteTokens.length) return false;

  // Responsibility/collaboration modifiers in the source must never be dropped in auto-apply.
  for (const mod of RESPONSIBILITY_MODIFIERS) {
    const stemmedMod = stemEquivToken(mod);
    if (sourceTokens.some((t) => t === stemmedMod || t === mod) &&
        !claimTokens.some((t) => t === stemmedMod || t === mod)) {
      return false;
    }
  }

  // Every content token in claim must be grounded in source.
  if (claimTokens.some((t) => !equivTokenMatches(t, sourceTokens))) return false;
  // For user sources, require full bidirectional token preservation so omitted context/modifiers trigger review.
  // For existing resume bullets, allow trimming trailing prepositional phrases when the core verb/terms remain intact.
  if (sourceKind !== 'resume') {
    if (quoteTokens.some((t) => !equivTokenMatches(t, claimTokens))) return false;
  } else {
    if (!equivTokenMatches(quoteTokens[0], claimTokens)) return false;
    const dropped = quoteTokens.filter((t) => !equivTokenMatches(t, claimTokens));
    if (dropped.some((t) => /^\d/.test(t)) || (dropped.length > 0 && /\b(?:and|or|but|while)\b/i.test(quote))) {
      return false;
    }
  }
  return true;
}

function normalizeRoutineWording(text) {
  return text
    .replace(/\b(?:which|that)\s+can\s+(?=[a-z]+\b)/giu, 'to ')
    .replace(/\b(?:do|perform|conduct)\s+(?:further\s+)?(?:[Aa]nalysis)\b/gu, 'analyze')
    .replace(/\b(?:analy[sz]e)\s+(?:it|them)\b/giu, 'analyze')
    .replace(/\b(?:alongside|together with)\b/giu, 'with')
    .replace(/\bMCP\s+(?:server|integration)\b/giu, 'MCP');
}

export function equivalentRoutineEditClaim(before, after) {
  // The pronoun is the object here. Dropping it can turn supporting data
  // into the object of the action even when the remaining words all match.
  const linkedActions = (text) => [...String(text ?? '').toLowerCase()
    .matchAll(/\b(\p{L}{3,})\s+(it|them)\s+(?:with|alongside|together with)\b/gu)]
    .map(([, verb, object]) => `${verb} ${object}`).sort();
  const originalLinks = linkedActions(before);
  const revisedLinks = linkedActions(after);
  if (originalLinks.length !== revisedLinks.length ||
      originalLinks.some((link, index) => link !== revisedLinks[index])) return false;
  return equivalentEditClaim(before, after) ||
    equivalentEditClaim(normalizeRoutineWording(before), normalizeRoutineWording(after));
}

function checkNumericAndScope(context, quote, claim, derivedMetric, fact, options) {
  const combinedSource = `${context} ${quote}`;
  const crossLanguage = HAN.test(quote) !== HAN.test(claim);
  if (!crossLanguage && hasDirectionConflict(combinedSource, claim)) {
    return { ok: false, usedDerivation: false, rewrittenQuote: null };
  }
  const sourceEntries = extractQuantityEntries(combinedSource, options);
  const sourceQuantities = new Set(sourceEntries.map(({ qty }) => qty));
  let rewrittenQuote = null;
  let usedDerivation = false;
  if (derivedMetric) {
    rewrittenQuote = metricRewrite(derivedMetric, fact);
    if (rewrittenQuote) {
      for (const entry of extractQuantityEntries(rewrittenQuote)) {
        sourceEntries.push(entry);
        sourceQuantities.add(entry.qty);
      }
    }
  }
  const claimEntries = extractQuantityEntries(claim, options);
  for (const { qty, objectWords, metricAnchors } of claimEntries) {
    if (!sourceQuantities.has(qty)) {
      return { ok: false, usedDerivation: false, rewrittenQuote: null };
    }
    if (!crossLanguage && objectWords.length) {
      const matchingSourceEntries = sourceEntries.filter((entry) => entry.qty === qty);
      const headNoun = objectWords.findLast((w) => !TECH_ALIASES.has(w)) || objectWords.at(-1);
      const paired = matchingSourceEntries.some((entry) =>
        entry.objectWords.length === 0 ||
        entry.objectWords.some((sw) => sw === headNoun || (sw.length >= 4 && headNoun.length >= 4 && (sw.startsWith(headNoun) || headNoun.startsWith(sw)))));
      if (!paired) {
        return { ok: false, usedDerivation: false, rewrittenQuote: null };
      }
    }
    if (!crossLanguage && metricAnchors.length) {
      const matchingSourceEntries = sourceEntries.filter((entry) => entry.qty === qty);
      const hasSourceAnchors = matchingSourceEntries.some((entry) => entry.metricAnchors.length > 0);
      if (hasSourceAnchors) {
        const anchored = matchingSourceEntries.some((entry) =>
          entry.metricAnchors.some((sa) => metricAnchors.some((ca) =>
            sa === ca || (sa.length >= 4 && ca.length >= 4 && (sa.startsWith(ca) || ca.startsWith(sa))))));
        if (!anchored) {
          return { ok: false, usedDerivation: false, rewrittenQuote: null };
        }
      }
    }
    if (rewrittenQuote && extractQuantities(rewrittenQuote).includes(qty) &&
        !extractQuantities(combinedSource).includes(qty)) {
      usedDerivation = true;
    }
  }
  if (usedDerivation && derivedMetric) {
    // Verify the claim's direction matches the derived metric operation (decrease vs increase).
    if (derivedMetric.operation === 'percent_decrease') {
      if (INCREASE_WORDS.test(claim) || !DECREASE_WORDS.test(claim)) {
        return { ok: false, usedDerivation: false, rewrittenQuote: null };
      }
    } else if (derivedMetric.operation === 'percent_increase') {
      if (DECREASE_WORDS.test(claim) || !INCREASE_WORDS.test(claim)) {
        return { ok: false, usedDerivation: false, rewrittenQuote: null };
      }
    }
    const contextBeforeRange = fact.quote.slice(0, fact.quote.indexOf(metricRewriteTarget(derivedMetric))).toLowerCase();
    const subjectWords = (contextBeforeRange.match(/[a-z]{4,}/g) || [])
      .filter((word) => !new Set(['from', 'with', 'that', 'this', 'used', 'reduced', 'decreased', 'increased', 'cut']).has(word));
    const claimLower = claim.toLowerCase();
    if (subjectWords.length && !subjectWords.some((word) => claimLower.includes(word))) {
      return { ok: false, usedDerivation: false, rewrittenQuote: null };
    }
  }
  // Preserve explicit scope qualifiers (prototype, coursework, internship, test environment, etc.).
  const claimedScope = new Set([...claim.matchAll(EVIDENCE_SCOPE)].map(([label]) => label.toLowerCase()));
  for (const [label] of context.matchAll(EVIDENCE_SCOPE)) {
    if (!claimedScope.has(label.toLowerCase())) return { ok: false, usedDerivation: false, rewrittenQuote: null };
  }
  return { ok: true, usedDerivation, rewrittenQuote };
}

function normalizeExperienceMeasurements(text) {
  return text.normalize('NFKC')
    .replace(/\b(?:around|nearly)\s+(?=\d)|大约|大約|大概|約/giu, ' approximately ')
    .replace(/百分之\s*([零〇一二两兩三四五六七八九十]{1,3}|\d+(?:\.\d+)?)/gu, (_, amount) =>
      ` ${/^\d/u.test(amount) ? amount : chineseQuantity(amount)}% `)
    .replace(/\b(?:median|50th\s+percentile)\b|中位数|中位數/giu, ' p50 ')
    .replace(/\b(\d{1,2}(?:\.\d+)?)(?:st|nd|rd|th)\s+percentile\b/giu, ' p$1 ')
    .replace(/(?<![a-z0-9])p\s*(\d{1,2}(?:\.\d+)?)(?![a-z0-9])/giu, ' p$1 ')
    .replace(/\bone(?=\s+(?:\w+\s+){0,3}(?:interns?|jobs?|workflows?|pipelines?|reports?|tests?|deployments?)\b)/giu, '1')
    .replace(/\b(\d+(?:\.\d+)?)\s*s\b/giu, '$1 seconds');
}

function experiencePercentiles(text) {
  const labels = new Set([...text.matchAll(/\bp\d{1,2}(?:\.\d+)?\b/giu)].map(([label]) => label.toLowerCase()));
  const pairs = text.split(/\s+(?:and|while|but|with(?=\s+p\d))\s+|[,;，；。！？]|(?<=[.!?])\s+/iu).flatMap((clause) => {
    const matches = [...clause.matchAll(/\bp\d{1,2}(?:\.\d+)?\b/giu)];
    if (matches.length !== 1) return [];
    return extractQuantities(clause)
      .filter((quantity) => / (?:second|millisecond|minute|hour|day|week|month|year|%|×)$/u.test(quantity))
      .map((quantity) => `${matches[0][0].toLowerCase()} ${quantity}`);
  });
  return { labels, pairs };
}

export function changesExperienceMeasurements(before, after) {
  const source = normalizeExperienceMeasurements(before);
  const candidate = normalizeExperienceMeasurements(after);
  const scopeLabels = (text) => new Set([...text.matchAll(EVIDENCE_SCOPE)]
    .map(([scope]) => scope.toLowerCase()).filter((scope) => scope !== 'only'));
  const sourceScope = scopeLabels(source);
  const candidateScope = scopeLabels(candidate);
  if (sourceScope.size !== candidateScope.size || [...sourceScope].some((scope) => !candidateScope.has(scope))) return true;
  const left = experiencePercentiles(source);
  const right = experiencePercentiles(candidate);
  if (left.labels.size !== right.labels.size || [...left.labels].some((label) => !right.labels.has(label))) return true;
  if (left.pairs.length && right.pairs.length &&
      (left.pairs.some((pair) => !right.pairs.includes(pair)) || right.pairs.some((pair) => !left.pairs.includes(pair)))) return true;
  if (extractQuantities(source).length !== extractQuantities(candidate).length ||
      hasDirectionConflict(source, candidate) || hasDirectionConflict(candidate, source)) return true;
  const decrease = (text) => DECREASE_WORDS.test(text) || /\b(?:down\s+to|fell|fallen|took\s+less)\b/iu.test(text);
  const increase = (text) => INCREASE_WORDS.test(text) || /\b(?:up\s+to|rose|risen)\b/iu.test(text);
  if (extractQuantities(source).length > 0 &&
      ((decrease(source) && !increase(source) && increase(candidate) && !decrease(candidate)) ||
       (increase(source) && !decrease(source) && decrease(candidate) && !increase(candidate)))) return true;
  const options = { splitCountContext: true };
  return !checkNumericAndScope('', source, candidate, null, null, options).ok ||
    !checkNumericAndScope('', candidate, source, null, null, options).ok;
}

const EXPERIENCE_TECH = new Set([
  'ansible', 'apache', 'aws', 'azure', 'claude', 'cpp', 'databricks', 'docker', 'dynamodb', 'excel', 'figma', 'flask',
  'gcp', 'git', 'github', 'grafana', 'java', 'javascript', 'jenkins', 'jira', 'kafka', 'kubernetes', 'linux', 'mongodb',
  'mysql', 'nginx', 'node.js', 'openai', 'php', 'postgresql', 'prometheus', 'python', 'redis', 'rust', 'snowflake',
  'sql', 'sqlite', 'terraform', 'typescript',
]);

export function changesExperienceTechnicalTerms(before, after) {
  const knownTechnology = (text) => new Set(tokenizeWords(text)
    .map((word) => canonicalToken(word.toLowerCase() === 'terrafrom' ? 'Terraform' : word))
    .filter((word) => EXPERIENCE_TECH.has(word)));
  const sourceTools = knownTechnology(before);
  const candidateTools = knownTechnology(after);
  return sourceTools.size !== candidateTools.size || [...sourceTools].some((tool) => !candidateTools.has(tool)) ||
    unseenHighSignalTerms(before, after).some((term) => !/^p\d{1,2}(?:\.\d+)?$/iu.test(term) &&
      !(canonicalToken(term) === 'terraform' && /\bterrafrom\b/iu.test(before)));
}

function skillTokens(value) {
  return tokenizeWords(value).map(canonicalToken);
}

function supportsSkill(context, quote, claim) {
  if (!SKILL_LABEL.test(claim)) return false;
  const label = skillTokens(claim);
  const affirmative = skillTokens(context);
  const quoted = skillTokens(quote);
  if (!label.length || label.length > 7 || label.some((term) => /^[<>+=-]?\d/.test(term))) return false;
  if (SKILL_QUALIFIER.test(claim)) return false;

  const matchesToken = (src, target) => src === target ||
    (target.length >= 5 && src.length >= 5 && levenshtein(src, target) <= 2);

  const containsLabel = (tokens) => tokens.some((_, start) =>
    label.every((term, offset) => tokens[start + offset] && matchesToken(tokens[start + offset], term)) ||
    (CLOUD_VENDOR_PREFIXES.has(label[0]) && label.length > 1 && tokens.some((t) => matchesToken(t, label[1]))));

  if (!containsLabel(quoted) || !containsLabel(affirmative)) return false;
  if (affirmative.length === label.length || SKILL_LIST.test(context) ||
      /^(?:技术技能|技術技能|技能)\s*[:：]/u.test(context)) return true;
  return !/\b(?:colleagues?|mentors?|coworkers?|everyone else|other people|watched|read about|looking to learn)\b/i.test(context);
}

function matchesListedSkill(labels, { claim, quote }) {
  const name = skillTokens(claim).join(' ');
  return SKILL_LABEL.test(claim) && !SKILL_QUALIFIER.test(claim) && Boolean(name) &&
    labels.some((label) => skillTokens(label).join(' ') === name && findSourceSpans(quote, label).length > 0);
}

function metricRewriteTarget(metric) {
  return typeof metric?.quote === 'string' ? metric.quote : '';
}

function knownUserSkill(sources, directive, claim) {
  const target = skillTokens(claim);
  return sources.some((source) => {
    if (source.kind !== 'user' || source.id === directive.id) return false;
    const tokens = skillTokens(source.text);
    const hasMatch = target.every((term) => tokens.some((src) => src === term ||
      (term.length >= 5 && src.length >= 5 && levenshtein(src, term) <= 2)));
    if (!hasMatch) return false;
    const spans = findSourceSpans(source.text, claim);
    if (spans.length) {
      const stated = listedSkillClaims(source.text, spans[0]);
      if (stated) return matchesListedSkill(stated, { claim, quote: claim });
      const passages = userEvidencePassages(source.text, spans[0]);
      if (!passages.length || passages.every(({ context }) => PASSIVE_SKILL_EXPOSURE.test(context))) return false;
    } else if (/[?？]/.test(source.text) || INTERROGATIVE_START.test(source.text.trim()) || PASSIVE_SKILL_EXPOSURE.test(source.text)) {
      return false;
    }
    const usage = source.text.match(/(?:^|[.!;]\s*)(?:(?:i|we)\s+|(?:i|we)['’]ve\s+)?(?:use|uses|used)\s+(.+?)\s+to\s+([^.!;]+)/i);
    if (usage && !skillTokens(usage[1]).some((t) => target.includes(t)) &&
        skillTokens(usage[2]).some((t) => target.includes(t))) {
      return false;
    }
    return !hasUnsupportedContext(source.text);
  });
}

function supportsSkillRequest(source, span, fact, sources) {
  const labels = listedSkillClaims(source.text, span, NAMED_SKILL_DESTINATION);
  return Boolean(labels && matchesListedSkill(labels, fact) && knownUserSkill(sources, source, fact.claim));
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

function completeClaim(claim) {
  const action = claim.replace(/\\(?:textbf|textit|emph)\s*\{([^{}]+)\}/g, '$1')
    .replace(/^[\p{L}][\p{L}\p{M}\p{N} /&()+-]{0,60}:\s*/u, '');
  if (!action || CLAIM_FRAGMENT.test(action)) return false;
  const tokens = tokenizeWords(action);
  return tokens.length > 1 && (/[\p{Ll}]{2,}/u.test(action) || CHINESE_ACTION.test(action));
}

export function equivalentEditClaim(original, revised) {
  const left = String(original ?? '').trim();
  const right = String(revised ?? '').trim();
  if (!left || !right) return false;
  if (HAN.test(left) !== HAN.test(right)) return false;
  if (hasDirectionConflict(left, right) || hasDirectionConflict(right, left)) return false;

  const qLeft = extractQuantityEntries(left);
  const qRight = extractQuantityEntries(right);
  if (qLeft.length !== qRight.length) return false;
  const sortEntries = (entries) => entries.map((e) => `${e.qty}:${e.objectWords.join(' ')}:${e.metricAnchors.join(' ')}`).sort();
  const sLeft = sortEntries(qLeft);
  const sRight = sortEntries(qRight);
  if (sLeft.some((entry, i) => entry !== sRight[i])) return false;

  const scopeLeft = new Set([...left.matchAll(EVIDENCE_SCOPE)].map(([m]) => m.toLowerCase()));
  const scopeRight = new Set([...right.matchAll(EVIDENCE_SCOPE)].map(([m]) => m.toLowerCase()));
  if (scopeLeft.size !== scopeRight.size || [...scopeLeft].some((s) => !scopeRight.has(s))) return false;

  const leftWords = tokenizeWords(left).map((w) => w.toLowerCase());
  const rightWords = tokenizeWords(right).map((w) => w.toLowerCase());
  for (const w of SCOPE_WORDS) {
    if (leftWords.includes(w) !== rightWords.includes(w)) return false;
  }
  if (unseenHighSignalTerms(left, right).length > 0 || unseenHighSignalTerms(right, left).length > 0) return false;

  const leftTokens = equivalenceTokens(left, { preserveCompressionScope: true });
  const rightTokens = equivalenceTokens(right, { preserveCompressionScope: true });
  if (!leftTokens.length || !rightTokens.length) return false;
  // Bidirectional token preservation prevents one-page compression from dropping facts/clauses.
  if (leftTokens.some((t) => !equivTokenMatches(t, rightTokens))) return false;
  if (rightTokens.some((t) => !equivTokenMatches(t, leftTokens))) return false;
  return true;
}

function checkEditEvidence({
  facts, sources, targetRoleId, operation, text, derivedMetric, riskLevel = 'low', reviewReason = '',
  exactUserSourceId, allowRoutineRewrite = false,
} = {}, repairs) {
  const fail = (reason) => ({ status: 'rejected', reason, reviewReason: '' });

  if (typeof text !== 'string' || !text.trim() || text.length > 4096 ||
      !Array.isArray(facts) || !facts.length || facts.length > 24 || !Array.isArray(sources) ||
      (targetRoleId !== undefined && targetRoleId !== null && (typeof targetRoleId !== 'string' || !targetRoleId))) {
    return fail('The new wording needs a confirmed resume fact.');
  }
  const byId = new Map();
  for (const source of sources) {
    if (!source || typeof source.id !== 'string' || !source.id || typeof source.text !== 'string' ||
        !SOURCE_KINDS.has(source.kind) || byId.has(source.id)) {
      return fail('Could not verify the evidence sources.');
    }
    byId.set(source.id, source);
  }

  const ranges = [];
  const reviewReasons = [];
  if (riskLevel === 'needs_review') {
    reviewReasons.push(String(reviewReason || '').trim() || 'Review the formatted wording before applying.');
  }
  let usedDerivation = false;

  for (const fact of facts) {
    const source = byId.get(fact?.sourceId);
    if (!source) return fail('A proposed claim has no confirmed evidence source.');
    if (targetRoleId && source.roleId !== targetRoleId) {
      const passages = source.rolePassages?.filter((part) => findSourceSpans(part.text, fact.quote).length);
      if (!passages?.length || passages.some((part) => part.roleId !== targetRoleId)) {
        return fail('The cited fact belongs to a different or unspecified role. Which employer or role should receive this experience?');
      }
    }
    const sourceSpans = findSourceSpans(source.text, fact.quote);
    const claim = exactSpan(text, fact.claim);
    if (!sourceSpans.length || !claim || fact.quote.length > 4096 || fact.claim.length > 4096) {
      return {
        ...fail('A proposed claim could not be matched to its source or to the requested wording.'),
        ...(!sourceSpans.length && claim && typeof fact.quote === 'string' && fact.quote.length <= 4096 && { retryCitation: true }),
      };
    }

    const user = source.kind === 'user';
    const primarySpan = sourceSpans[0];
    const listed = operation === 'add_skills' && user ? listedSkillClaims(source.text, primarySpan) : null;
    if (listed) {
      if (!matchesListedSkill(listed, fact)) {
        return fail('A proposed skill does not match an explicitly stated skill name.');
      }
    } else {
      const passages = user
        ? sourceSpans.flatMap((span) => userEvidencePassages(source.text, span))
        : sourceSpans.map((span) => ({ context: sourceClause(source.text, span), quote: fact.quote }))
            .filter(({ context }) => context && !hasUnsupportedContext(context));
      // A directly requested quotation is usable as the user's own wording.
      // Keep the source/role and surrounding negative or third-party context checks.
      if (!passages.length && user && source.id === exactUserSourceId && fact.quote === text &&
          !hasUnsupportedContext(source.text) && !/[?？]/u.test(source.text) &&
          /^(?:(?:please|请|請)\s*)?(?:add|include|insert|use|write|copy|keep|把|将|將|添加|加入|保留|原样|原樣)/iu.test(source.text.trim())) {
        passages.push({ quote: fact.quote, context: fact.quote });
      }

      if (!passages.length) {
        if (operation !== 'add_skills' || !user || !supportsSkillRequest(source, primarySpan, fact, sources)) {
          return fail('The cited wording does not establish an affirmative candidate fact.');
        }
      } else if (operation === 'add_skills') {
        if (!passages.some(({ context, quote }) => supportsSkill(context, quote, fact.claim))) {
          return fail('A proposed skill is not supported by the cited candidate fact.');
        }
      } else {
        if (!completeClaim(fact.claim.trim())) {
          return fail('A proposed claim is not a complete statement.');
        }
        const combinedContext = passages.map(({ context }) => context).join(' ');
        const numericCheck = checkNumericAndScope(combinedContext, fact.quote, fact.claim, derivedMetric, fact);
        if (!numericCheck.ok) {
          return fail('A proposed claim changes the cited quantities or scope.');
        }
        if (numericCheck.usedDerivation) usedDerivation = true;

        if (HAN.test(fact.quote) !== HAN.test(fact.claim)) {
          reviewReasons.push('Translated or adapted across languages — review wording before applying.');
        } else {
          const effectiveQuote = numericCheck.usedDerivation && numericCheck.rewrittenQuote ? numericCheck.rewrittenQuote : fact.quote;
          const effectiveContext = numericCheck.usedDerivation && numericCheck.rewrittenQuote
            ? combinedContext.replace(fact.quote, numericCheck.rewrittenQuote)
            : combinedContext;
          const unseen = unseenHighSignalTerms(`${effectiveContext} ${effectiveQuote}`, fact.claim);
          if (unseen.length) {
            reviewReasons.push(`Introduced standardized or inferred terms (${unseen.slice(0, 3).join(', ')}) — review before applying.`);
          } else if (!isProvablyEquivalentClaim(effectiveContext, effectiveQuote, fact.claim, source.kind) &&
                     !(allowRoutineRewrite && isProvablyEquivalentClaim(normalizeRoutineWording(effectiveContext),
                       normalizeRoutineWording(effectiveQuote), normalizeRoutineWording(fact.claim), source.kind))) {
            reviewReasons.push('Reworded or condensed phrasing — review wording before applying.');
          }
        }
      }
    }
    ranges.push({ ...claim, fact });
  }

  if (derivedMetric && !usedDerivation) {
    return fail('The proposed calculation could not be verified against the cited figures.');
  }

  let previous;
  ranges.sort((left, right) => left.start - right.start);
  for (const range of ranges) {
    const gap = text.slice(previous?.end || 0, range.start);
    if (range.start < (previous?.end || 0) || !CONNECTORS_ONLY.test(gap)) {
      return fail('Some of the new wording is missing its own supporting evidence.');
    }
    if (operation !== 'add_skills' && previous && previous.fact.sourceId !== range.fact.sourceId) {
      const left = previous.fact.claim;
      const right = range.fact.claim;
      const separated = SENTENCE_BREAK.test(left.slice(-1)) || SENTENCE_BREAK.test(gap);
      const repairable = repairs && COORDINATING_GAP.test(gap) &&
        (gap.trim() || TRAILING_COMMA.test(left) || COORDINATING_PREFIX.test(right));
      if (!completeClaim(left) || !completeClaim(right) || (!separated && !repairable)) {
        return fail('Facts from different sources need separate, complete statements.');
      }
      if (!separated) repairs.joins.push({ previous, range });
    }
    previous = range;
  }
  if (repairs) repairs.ranges = ranges;
  if (!CONNECTORS_ONLY.test(text.slice(previous.end))) {
    return fail('Some of the new wording is missing its own supporting evidence.');
  }

  if (reviewReasons.length) {
    return { status: 'needs_confirm', reason: null, reviewReason: reviewReasons[0] };
  }
  return { status: 'approved', reason: null, reviewReason: '' };
}

export function evaluateVerifiedEdit(input) {
  const result = checkEditEvidence(input);
  return { ...result, text: input?.text, facts: input?.facts };
}

export function validateEditEvidence(input) {
  const result = checkEditEvidence(input);
  if (result.status === 'approved') return null;
  return result.reason || result.reviewReason || 'Needs confirmation.';
}

export function prepareVerifiedEdit(input) {
  const repairs = { joins: [] };
  const result = checkEditEvidence(input, repairs);
  if (result.status === 'rejected' || !repairs.joins.length) {
    return { ...result, text: input.text, facts: input.facts };
  }

  // Only change the punctuation and casing at boundaries between verified claims.
  const claims = new Map();
  const splitBefore = new Set();
  for (const { previous, range } of repairs.joins) {
    claims.set(previous, (claims.get(previous) ?? previous.fact.claim).replace(TRAILING_COMMA, ''));
    const statement = range.fact.claim.replace(COORDINATING_PREFIX, '');
    claims.set(range, statement.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase()));
    splitBefore.add(range);
  }
  let position = 0;
  let text = '';
  const replacements = new Map();
  for (const range of repairs.ranges) {
    const claim = claims.get(range) ?? range.fact.claim;
    text += (splitBefore.has(range) ? '. ' : input.text.slice(position, range.start)) + claim;
    position = range.end;
    if (claim !== range.fact.claim) replacements.set(range.fact, { ...range.fact, claim });
  }
  text += input.text.slice(position);
  const facts = input.facts.map((fact) => replacements.get(fact) ?? fact);
  const rechecked = evaluateVerifiedEdit({ ...input, text, facts });
  return { ...rechecked, text, facts };
}
