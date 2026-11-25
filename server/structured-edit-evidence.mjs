const SOURCE_KINDS = new Set(['user', 'resume', 'experience']);
const CLAUSE_BREAK = /[.!?]\s+|[。！？；]\s*|[\r\n;]+|(?:,\s*|\s+)(?:but|however)\s+|(?:,\s*(?:and\s+)?|\s+(?:and|then)\s+)(?=(?:please\s+)?(?:add|include|mention|highlight|put|claim|say|rewrite|change|fix|insert|append)\b)|[，,]\s*(?=(?:请|請)?(?:帮我|幫我|把|加到|添加|放到|写进|寫進|写入))/giu;
const UNSUPPORTED_CONTEXT = /\b(?:no|not|never|without|cannot|can['’]t|didn['’]t|don['’]t|hadn['’]t|haven['’]t|isn['’]t|weren['’]t|wouldn['’]t|might|maybe|possibly|could|may have|if|pretend|invent|fabricat\w*|make up|as if|example|hypothetical|(?:claim|say|imply|assert) (?:that|i|we)|plan to|want to|hope to|intend to|going to|future|aspirational|job (?:posting|description)|(?:this|the) posting)\b|没有|沒有|没用|沒用|没做|沒做|未曾|从未|從未|不曾|可能|假设|假設|计划|計劃|打算|预计|預計|将会|將會|未来|未來|捏造/iu;
const REQUEST = /^(?:please\s+)?(?:(?:i|we)\s+(?:wanna|want to|would like to|need to)\s+|(?:i|we)['’]d like to\s+|(?:can|could|would|will) you\s+)?(?:please\s+)?(?:add|include|mention|incorporate|highlight|emphasize|put|work)\s+/i;
const OWNED_FACT = /^(?:my|our)\s+(?:(?:[\p{L}\p{N}.+\-]+\s+){0,8}(?:experience|role|work|research|projects?|publications?|papers?|skills?|certifications?|training|credentials?|assistantship|internship|fellowship)\b|(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:years?|months?|weeks?)\s+as\b)/iu;
const EDIT_DESTINATION = /\s+(?:to|in|into|under)\s+(?:the\s+|my\s+|our\s+)?(?:professional\s+|technical\s+)?(?:highlights|summary|skills)\b/i;
const OVERVIEW_DESTINATION = /\s+(?:to|in|into|under)\s+(?:the\s+|my\s+|our\s+)?(?:professional\s+)?(?:highlights|summary)\b/i;
const ENGLISH_ROLE_SCOPE = /^(?:at|in|for|on)\s+[^,]+,\s*/i;
const FIRST_PERSON = /^(?:(?:i|we)\s+(?!(?:wanna|will|would|should|must|please|need|wish)\b)|(?:i|we)['’]ve\s+)(?=\p{L})/iu;
const CONVERSATIONAL_PREFIX = /^(?:(?:yes|sure|actually|also)[,:]?\s+)+/i;
const CONTINUING_SEPARATOR = /^(?:[.!;。！；][ \t\r\n]*|\r?\n)$/u;
const PASSIVE_ACTION = /^[\p{L}\p{M}-]+\s+by\b/iu;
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
const CLAIM_ACTION = /^(?:appl(?:ied|ies)|builds|coordinat(?:ed|es)|complet(?:ed|es)|contribut(?:ed|es)|creat(?:ed|es)|deliver(?:ed|s)|design(?:ed|s)|develop(?:ed|s)|deploy(?:ed|s)|document(?:ed|s)|earn(?:ed|s)|evaluat(?:ed|es)|help(?:ed|s)|implement(?:ed|s)|improv(?:ed|es)|increas(?:ed|es)|led|leads|maintain(?:ed|s)|manag(?:ed|es)|optimiz(?:ed|es)|present(?:ed|s)|process(?:ed|es)|publish(?:ed|es)|receiv(?:ed|es)|reduc(?:ed|es)|research(?:ed|es)|serv(?:ed|es)|support(?:ed|s)|test(?:ed|s)|train(?:ed|s)|us(?:ed|es)|verif(?:ied|ies)|work(?:ed|s)|wrote|writes)\b/;
const CLAIM_FRAGMENT = /^(?:[<>+=-]?\d|(?:about|approximately|as|at least|by|for|from|in|of|over|roughly|since|to|using|with|duration|years?|months?|weeks?|days?|hours?|minutes?|seconds?)\b|为期|為期|超过|超過|至少|约|約)/iu;
const SKILL_LABEL = /^[\p{L}\p{M}\p{N}./+#() -]{1,80}$/u;
const SKILL_QUALIFIER = /\b(?:all|required|desired|preferred|skills?|tools?|qualifications?|required by|from|advanced|basic|beginner|expert|senior|junior|proficiency|level|years?|months?|weeks?)\b/i;
const PERSONAL_SKILL_DESTINATION = /^(.+?)\s+(?:to|in|into|under)\s+(?:my|our)\s+(?:technical\s+)?skills(?:\s+section)?[.!]?$/i;
const NAMED_SKILL_DESTINATION = /^(.+?)\s+(?:to|in|into|under)\s+(?:the\s+)?(?:[\p{L}\p{N}&/+ -]{1,80}\s+)?skills(?:\s+(?:section|list))?[.!]?$/iu;
const PERSONAL_SKILLS = /^(?:my|our)\s+(?:technical\s+)?skills\s*(?::|\b(?:are|include)\b)\s*/i;
const SKILL_USAGE = /^(?:used|using|applied|practiced|tested|implemented|developed|deployed|maintained|researched|taught|worked (?:as|with|on|in)|experience (?:with|in|using)|proficiency in|proficient in|trained in|learned)\b/;
const SKILL_LIST = /^\s*(?:technical skills|skills|languages|programming languages|tools|frameworks|libraries|databases|platforms)\s*:/i;
const CHINESE_SUBJECT = /^(?:在[^，,]+[，,]\s*)?我(?:们|們)?(?:曾经|曾經|曾|已经|已經|已)?\s*/u;
const CHINESE_ACTION = /^(?:使用|用过|用過|用|开发|開發|设计|設計|负责|負責|担任|擔任|从事|從事|参与|參與|研究|构建|構建|建立|完成|领导|領導|维护|維護|实现|實現|发表|發表|获得|獲得|改善|提高|降低|缩短|縮短|工作|学习|學習)/u;
const CHINESE_DIGITS = '零一二三四五六七八九';
const OMIT_WORDS = new Set(['a', 'an', 'the', 'i', 'we', 'my', 'our', 'and', 'primarily', 'mainly', 'also', 'additionally']);
const SCOPE_WORDS = new Set(['primarily', 'mainly']);
const WORD_ALIASES = new Map([
  ['authored', 'wrote'], ['built', 'developed'], ['created', 'developed'],
  ['decreased', 'reduced'], ['cut', 'reduced'], ['assisted', 'helped'],
  ['working', 'worked'], ['cnns', 'cnn'], ['apis', 'api'],
  ['about', 'approximately'], ['roughly', 'approximately'],
  ['use', 'used'], ['uses', 'used'],
]);
// Compare known spellings of the same technology. Do not infer product families or adjacent skills.
const TECHNOLOGY_NAMES = new Map([
  ['terraform', ['terraform', 'terrafrom']],
  ['kubernetes', ['kubernetes', 'k8s']],
  ['dynamodb', ['amazon dynamodb', 'aws dynamodb', 'dynamodb']],
]);
const CANONICAL_TECHNOLOGY = new Map([...TECHNOLOGY_NAMES].flatMap(([name, spellings]) =>
  spellings.map((spelling) => [spelling, name])));

function technologySpellingPattern(spellings, flags) {
  const literal = spellings.map((spelling) => spelling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const start = '(?:(?<![\\p{L}\\p{M}\\p{N}_+#]|[\\p{L}\\p{M}\\p{N}]\\.)|(?<=\\p{Script=Han}))';
  const end = '(?:(?![\\p{L}\\p{M}\\p{N}_+#]|\\.[\\p{L}\\p{M}\\p{N}])|(?=\\p{Script=Han}))';
  return new RegExp(`${start}(?:${literal})${end}`, flags);
}

const TECHNOLOGY_SPELLINGS = technologySpellingPattern([...CANONICAL_TECHNOLOGY.keys()], 'gu');
const TOOL_ACTIONS = new Map([
  ['analyze', 'analyzed'], ['automate', 'automated'], ['configure', 'configured'],
  ['deploy', 'deployed'], ['design', 'designed'], ['develop', 'developed'],
  ['generate', 'generated'], ['implement', 'implemented'], ['initialize', 'initialized'],
  ['integrate', 'integrated'], ['maintain', 'maintained'], ['migrate', 'migrated'],
  ['monitor', 'monitored'], ['process', 'processed'], ['provision', 'provisioned'],
  ['test', 'tested'], ['validate', 'validated'],
]);
const TOOL_ACTION_VERBS = new Set(TOOL_ACTIONS.values());
const OTHER_ACTION_VERBS = /^(?:audited|collaborated|debugged|diagnosed|inspected|investigated|operated|performed|remediated|resolved|reviewed|secured|supervised|troubleshot)$/;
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
const TENURE = /^(?<role>[\p{L}][\p{L}\p{M}\p{N} /&-]{0,74}?)\s*\((?<duration>(?:(?:more than|over|at least|under|less than|up to|approximately|about)\s+)?\d+(?:\.\d+)?\+?\s+(?:years?|months?|weeks?))\)\s*:\s*(?<action>worked|served)\b(?<detail>.*)$/iu;
const TENURE_EXPERIENCE = /^(?:(?:my|our)\s+)?(?<duration>\d+(?:\.\d+)?[ -](?:years?|months?|weeks?))\s+(?:of\s+)?(?<role>[\p{L}][\p{L}\p{M} -]{0,75}?)\s+(?<type>experience|assistantship|internship|fellowship)\b(?<detail>.*)$/iu;
const SEPARATE_TENURE = /\b(?:from|until|since)\s+\d|\bfor\s+(?:(?:more than|over|at least)\s+)?\d|\band\s+(?:worked|served|managed|built|developed|taught|led|used|tested)\b/i;
const CHECK_DETAIL = /\s+with\s+([\p{L}][\p{L}\p{M}\s/&-]{0,56}?\s+(?:checks?|validation|verification|telemetry|logging))\b(?=\s*,|\s+(?:for|to|on|across|through|using)\b)/giu;
const EVIDENCE_SCOPE = /\b(?:proof.of.concept|prototype|coursework|tutorial|simulation|test(?:ing)? environment|demo(?:nstration)?|internship|fellowship|volunteer|only|solely|jointly|co.authored|co.built|co.developed)\b/giu;
const DETAIL_SCOPE = /\b(?:for|to|on|in|from|by|across|during|until|through|with|under|throughout|after|against|before|using|as|while|because|executed|built|implemented|led|mentor|colleague|team|coworker)\b/iu;

function exactSpan(text, snippet) {
  if (typeof snippet !== 'string' || !snippet.trim() || snippet !== snippet.trim()) return null;
  const start = text.indexOf(snippet);
  if (start < 0 || text.indexOf(snippet, start + 1) !== -1) return null;
  const end = start + snippet.length;
  const adjacent = (left, right) => WORD_EDGE.test(left || '') && WORD_EDGE.test(right || '') && !HAN.test(left + right);
  if (adjacent(text[start - 1], snippet[0]) || adjacent(text[end], snippet.at(-1))) return null;
  return { start, end };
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

function candidateAction(text) {
  if (PASSIVE_ACTION.test(text)) return false;
  const tokens = words(text);
  return CHINESE_ACTION.test(text) || (tokens.length > 1 && (TOOL_ACTION_VERBS.has(tokens[0]) ||
    OTHER_ACTION_VERBS.test(tokens[0]) || CLAIM_ACTION.test(tokens.join(' '))));
}

function classifyUserClause(text, canContinue) {
  const clause = text.replace(CONVERSATIONAL_PREFIX, '');
  const afterRequest = clause.replace(REQUEST, '');
  const owned = OWNED_FACT.test(afterRequest);
  const statedTenure = afterRequest !== clause && IMPLICIT_TENURE.test(afterRequest) && OVERVIEW_DESTINATION.test(afterRequest);
  // The request can supply a fact as its object. Its rationale is not evidence.
  if (owned || statedTenure) {
    const clauseBody = afterRequest.split(EDIT_DESTINATION, 1)[0];
    return !UNSUPPORTED_CONTEXT.test(clauseBody) &&
      (!statedTenure || !REQUIRED_QUALIFICATION.test(clauseBody)) ? { context: clauseBody, statedTenure } : null;
  }
  if (afterRequest !== clause || /[?？]$/.test(clause) || UNSUPPORTED_CONTEXT.test(clause)) return null;
  const chinese = clause.match(CHINESE_SUBJECT);
  if (chinese && CHINESE_ACTION.test(clause.slice(chinese[0].length))) return { context: clause, carriesSubject: true };
  const unscoped = clause.replace(ENGLISH_ROLE_SCOPE, '');
  const firstPerson = unscoped.match(FIRST_PERSON);
  if (firstPerson) return { context: unscoped, carriesSubject: candidateAction(unscoped.slice(firstPerson[0].length)) };
  if (canContinue && unscoped === clause && candidateAction(clause)) {
    return { context: clause, carriesSubject: true };
  }
  return null;
}

function userEvidencePassages(source, span) {
  const passages = [];
  let canContinue = false;
  for (const { start, end, separator } of clauseSpans(source)) {
    if (start >= span.end) break;
    const clause = classifyUserClause(source.slice(start, end).trim(), canContinue);
    // Carry the subject only through adjacent, independently affirmative clauses from this turn.
    canContinue = Boolean(clause?.carriesSubject && CONTINUING_SEPARATOR.test(separator) && !/\n\s*\n/.test(separator));
    if (!clause || end <= span.start || (clause.statedTenure && UNSUPPORTED_CONTEXT.test(source.replace(REQUEST, '')))) continue;
    const quote = source.slice(Math.max(start, span.start), Math.min(end, span.end)).trim();
    const proof = quote.replace(CONVERSATIONAL_PREFIX, '').replace(ENGLISH_ROLE_SCOPE, '');
    if (proof && clause.context.includes(proof)) passages.push({ context: clause.context, proof, quote });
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
  // These words authorize literal skill labels only. Deny contradictory or
  // hypothetical context elsewhere in the same turn for these short forms.
  const sourceContext = source.replace(REQUEST, '');
  if (UNSUPPORTED_CONTEXT.test(sourceContext) || REQUIRED_QUALIFICATION.test(sourceContext) ||
      CONDITIONAL_SKILLS.test(sourceContext)) return [];
  const labels = text.split(/\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+/i).map((label) => label.trim());
  if (labels.some((label) => !SKILL_LABEL.test(label) || !/\p{L}/u.test(label) ||
      /\b(?:19|20)\d{2}\b/.test(label) || SKILL_QUALIFIER.test(label))) return [];
  return labels;
}

function normalizeTenure(value) {
  const labeled = value.match(TENURE);
  if (labeled) {
    const { role, duration, action, detail } = labeled.groups;
    return SEPARATE_TENURE.test(detail) ? value : `${action} as ${role}${detail} for ${duration}`;
  }
  const nominal = value.match(TENURE_EXPERIENCE);
  if (!nominal) return value;
  const { role, duration, type, detail } = nominal.groups;
  if (SEPARATE_TENURE.test(detail)) return value;
  const title = type === 'assistantship' ? role + ' assistant' : type === 'internship' ? role + ' intern' :
    type === 'fellowship' ? role + ' fellow' : role;
  return `worked as ${title}${detail.replace(/^\s+working(?=\s+(?:(?:primarily|mainly|also)\s+)?(?:on|with|in)\b)/, '')} for ${duration}`;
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

function words(value, preserveScope = false) {
  const basic = value.normalize('NFKC').toLowerCase()
    .replace(/\\(?:textbf|textit|textnormal|texttt|emph|underline)(?=\s*\{)/g, '')
    .replace(/[{}]/g, '').replace(/\\([%&#_$])/g, '$1')
    .replace(TECHNOLOGY_SPELLINGS, (spelling) => CANONICAL_TECHNOLOGY.get(spelling))
    .replace(/\b[a-z]+\b/g, (word) => NUMBER_WORDS.get(word) || word)
    .replace(/[.!?]+$/, '').trim();
  const cleaned = normalizeTenure(basic)
    .replace(/\bin order to\b/g, 'to')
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
  return tokens.filter((token) => !OMIT_WORDS.has(token) || (preserveScope && SCOPE_WORDS.has(token)))
    .map((token) => WORD_ALIASES.get(token) || UNITS.get(token) || token);
}

function supportsClaim(context, quote, claim) {
  const claimWords = words(claim);
  if (!claimWords.some((word) => /\p{L}/u.test(word)) ||
      CLAIM_FRAGMENT.test(claim) || CLAIM_FRAGMENT.test(claimWords.join(' '))) return false;
  const claimedScope = new Set([...claim.matchAll(EVIDENCE_SCOPE)].map(([label]) => words(label).join(' ')));
  if ([...context.matchAll(EVIDENCE_SCOPE)].some(([label]) => !claimedScope.has(words(label).join(' ')))) return false;
  const fits = (source) => {
    const concise = source.replace(CHECK_DETAIL, (match, detail, offset) => {
      const continuation = source.slice(offset + match.length).trimStart();
      const quantity = (part) => /^(?:[<>]=?)?\d/.test(part);
      const firstClause = continuation.split(/[,.;!?]|\band\s+(?=[a-z]+ed\b)/i, 1)[0];
      if (DETAIL_SCOPE.test(detail) || [...detail.matchAll(EVIDENCE_SCOPE)].length ||
          words(detail).some(quantity) || words(firstClause).some(quantity)) return match;
      return '';
    });
    return [source, concise].some((version) => {
      const tokens = words(version);
      // Keep the full statement's subject and relationships. Only the
      // explicitly recognized check/detail adjunct can be pruned from the middle.
      return claimWords.every((word, index) => tokens[index] === word) || sameToolAction(tokens, claimWords);
    });
  };
  return fits(quote) && fits(context);
}

function supportsCitedStatements(passages, claim) {
  if (passages.some(({ context, proof }) => supportsClaim(context, proof, claim))) return true;
  const statements = claim.split(/(?<=[.!?;])\s+|(?<=[。！？；])\s*/u).filter(Boolean);
  if (statements.length < 2 || statements.length > passages.length) return false;
  let position = 0;
  for (const statement of statements) {
    const next = passages.findIndex(({ context, proof }, index) => index >= position && supportsClaim(context, proof, statement));
    if (next < 0) return false;
    position = next + 1;
  }
  return true;
}

function toolAction(tokens) {
  let action;
  let tool;
  let object;
  if (tokens[0] === 'used') {
    const purpose = tokens.indexOf('to', 2);
    if (purpose < 0) return null;
    action = TOOL_ACTIONS.get(tokens[purpose + 1]);
    tool = tokens.slice(1, purpose);
    object = tokens.slice(purpose + 2);
  } else {
    const instrument = tokens.findLastIndex((word) => word === 'using' || word === 'with');
    if (!TOOL_ACTION_VERBS.has(tokens[0]) || instrument < 2) return null;
    action = tokens[0];
    tool = tokens.slice(instrument + 1);
    object = tokens.slice(1, instrument);
  }
  // Omit an unquantified adjective while preserving the action, object, and all concrete details.
  if (object[0] === 'different' || object[0] === 'various') object.shift();
  return action && tool.length && object.length ? [action, tool.join(' '), object.join(' ')] : null;
}

function sameToolAction(source, claim) {
  if (source[0] !== 'used') return false;
  const supported = toolAction(source);
  const proposed = toolAction(claim);
  return Boolean(supported && proposed && proposed.every((part, index) => part === supported[index]));
}

export function equivalentEditClaim(original, revised) {
  const before = words(original, true);
  const after = words(revised, true);
  return before.join(' ') === after.join(' ') || sameToolAction(before, after) || sameToolAction(after, before);
}

function completeClaim(claim) {
  const action = claim.replace(/\\(?:textbf|textit|emph)\s*\{([^{}]+)\}/g, '$1')
    .replace(/^[\p{L}][\p{L}\p{M}\p{N} /&()+-]{0,60}:\s*/u, '');
  const tokens = words(action);
  return tokens.length > 1 && (CLAIM_ACTION.test(tokens.join(' ')) || TOOL_ACTION_VERBS.has(tokens[0]) ||
    OTHER_ACTION_VERBS.test(tokens[0]) || /^[a-z]{3,}ed$/.test(tokens[0]) || CHINESE_ACTION.test(action.replace(CHINESE_SUBJECT, '')));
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

function matchesListedSkill(labels, { claim, quote }) {
  const name = words(claim).join(' ');
  return SKILL_LABEL.test(claim) && name &&
    labels.some((label) => words(label).join(' ') === name && exactSpan(quote, label));
}

function knownUserSkill(sources, directive, claim) {
  const spellings = TECHNOLOGY_NAMES.get(words(claim).join(' ')) || [claim];
  const literal = technologySpellingPattern(spellings, 'iu');
  return sources.some((source) => {
    if (source.kind !== 'user' || source.id === directive.id) return false;
    const label = literal.exec(source.text)?.[0];
    const span = exactSpan(source.text, label);
    if (!span) return false;
    const stated = listedSkillClaims(source.text, span);
    if (stated) return matchesListedSkill(stated, { claim, quote: label });
    const context = userEvidencePassages(source.text, span)[0]?.context;
    if (!context || !supportsSkill(context, label, claim)) return false;
    // Something mentioned in the purpose clause of using a different tool is not itself a tool used.
    const usage = context.match(/^(?:(?:i|we)\s+|(?:i|we)['’]ve\s+)?(?:use|uses|used)\s+(.+?)\s+to\s+/i);
    return !usage || Boolean(exactSpan(usage[1], label));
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

function checkEditEvidence({ facts, sources, targetRoleId, operation, text, derivedMetric } = {}, repairs) {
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
    const user = source.kind === 'user';
    const listed = operation === 'add_skills' && user ? listedSkillClaims(source.text, quote) : null;
    if (listed) {
      if (!matchesListedSkill(listed, fact)) {
        return 'A proposed skill does not match an explicitly stated skill name.';
      }
    } else {
      const context = user ? '' : sourceClause(source.text, quote);
      const passages = user ? userEvidencePassages(source.text, quote) :
        context && !UNSUPPORTED_CONTEXT.test(context) ? [{ context, proof: fact.quote, quote: fact.quote }] : [];
      if (!passages.length) {
        if (operation !== 'add_skills' || !user || !supportsSkillRequest(source, quote, fact, sources)) {
          return 'The cited wording does not establish an affirmative candidate fact.';
        }
      } else if (operation === 'add_skills') {
        if (!passages.some(({ context, proof }) => supportsSkill(context, proof, fact.claim))) {
          return 'A proposed skill is not supported by the cited candidate fact.';
        }
      } else if (!supportsCitedStatements(passages, fact.claim)) {
        const verified = passages.some(({ context, proof, quote }) => {
          const computed = metricRewrite(derivedMetric, { ...fact, quote });
          const rewrite = user ? computed?.replace(CONVERSATIONAL_PREFIX, '').replace(ENGLISH_ROLE_SCOPE, '') : computed;
          return rewrite && supportsClaim(context.replace(proof, rewrite), rewrite, fact.claim);
        });
        if (!verified) {
          return 'A proposed claim changes the cited fact, its scope, or its quantities.';
        }
        usedDerivation = true;
      }
    }
    ranges.push({ ...claim, fact });
  }

  if (derivedMetric && !usedDerivation) return 'The proposed calculation could not be verified against the cited figures.';
  let previous;
  ranges.sort((left, right) => left.start - right.start);
  for (const range of ranges) {
    const gap = text.slice(previous?.end || 0, range.start);
    if (range.start < (previous?.end || 0) || !CONNECTORS_ONLY.test(gap)) {
      return 'Some of the new wording is missing its own supporting evidence.';
    }
    if (operation !== 'add_skills' && previous && previous.fact.sourceId !== range.fact.sourceId) {
      const left = previous.fact.claim;
      const right = range.fact.claim;
      const separated = SENTENCE_BREAK.test(left.slice(-1)) || SENTENCE_BREAK.test(gap);
      const repairable = repairs && COORDINATING_GAP.test(gap) &&
        (gap.trim() || TRAILING_COMMA.test(left) || COORDINATING_PREFIX.test(right));
      if (!completeClaim(left) || !completeClaim(right) || (!separated && !repairable)) {
        return 'Facts from different sources need separate, complete statements.';
      }
      if (!separated) repairs.joins.push({ previous, range });
    }
    previous = range;
  }
  if (repairs) repairs.ranges = ranges;
  return CONNECTORS_ONLY.test(text.slice(previous.end)) ? null : 'Some of the new wording is missing its own supporting evidence.';
}

export function validateEditEvidence(input) {
  return checkEditEvidence(input);
}

export function prepareVerifiedEdit(input) {
  const repairs = { joins: [] };
  const reason = checkEditEvidence(input, repairs);
  if (reason || !repairs.joins.length) return { reason, text: input.text, facts: input.facts };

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
  return { reason: validateEditEvidence({ ...input, text, facts }), text, facts };
}
