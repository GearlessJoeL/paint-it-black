// Compare only explicit, like-for-like measurements. Missing evidence, inferred
// tenure from dates, and subjective assessments cannot establish a discrepancy.
const MINIMUM = /\b(?:must|require[ds]?|requirements?|minimum|at least|no less than|or higher|or above)\b|\d\s*\+|>=|≥|最低|至少|要求|必须|须具备|申请时|达到|不低于|以上/i;
const OPTIONAL = /\b(?:preferred|optional|desirable|ideally|nice[- ]to[- ]have|bonus|a plus|up to|maximum|below|less than|under|without|not|no|or|equivalent)\b|[<>≤]|或|优先|加分|可选|最好|不要求|不需要|无需|不必|不限|以下|不超过|至多|最多|非必/i;
const LOWER_BOUND = /\b(?:over|more than|at least|minimum|or above|or higher)\b|[>≥]|\d\s*\+|超过|至少|以上|不低于/i;
const UNCERTAIN = /\b(?:goal|target|aspiring|planned|expected|previously|former|peak|historical|about|roughly|approximately|candidate|applicant|team member|clients?|students?|mentored|coached|taught|seeking|requirements?|required|not|no|under)\b|[<≤~≈]|目标|计划|希望|预计|曾经|历史|上赛季|最高(?!学历|学位)|约|不足|不到|并非|未达到|要求|学员|队友|对手/i;
const THIRD_PARTY = /\b(?:our (?:company|team|clients?)|we have|our staff|colleague|coworker|my manager|hired|managed a team|supervised|recruited)\b|本公司|团队拥有|本团队|我司|同事|招聘了|指导了/i;
const RANGE = /\d\s*(?:[-~–—/]|to|至|到)\s*\d/i;
const HEADING = /^(?:minimum requirements|requirements|required qualifications|minimum qualifications|最低要求|任职要求|岗位要求|硬性要求)[:：]?$/i;

function sentences(text) {
  return text.split(/[\r\n]+|(?<=[.!?])\s+|(?<=[。！？；;])/).map(s => s.trim()).filter(Boolean);
}

function* requirements(text) {
  let heading = '';
  for (const line of sentences(text)) {
    if (HEADING.test(line)) {
      heading = 'required';
      continue;
    }
    if (/^(?:preferred(?: qualifications| skills)?|optional|nice[- ]to[- ]have|bonus|加分项|优先条件|可选条件)[:：]?$/i.test(line)) {
      heading = 'optional';
      continue;
    }
    if (/[:：]$/.test(line)) heading = '';
    if (line.length > 360 || heading === 'optional' || THIRD_PARTY.test(line)) continue;
    const clause = line.replace(/\b(?:or higher|or above|no less than)\b|>=/gi, '≥');
    if ((heading === 'required' || MINIMUM.test(line)) && !OPTIONAL.test(clause)) yield line;
  }
}

const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const DIGITS = '零一二三四五六七八九十';
const YEARS = new RegExp(String.raw`(?<![\d.])(?:\d{1,2}(?:\.\d+)?|[零一二两三四五六七八九十]|\b${NUMBERS.join('|\\b')})\s*\+?\s*(?:years?\b|yrs?\b|年)`, 'gi');

function tenure(text) {
  const matches = [...text.matchAll(YEARS)];
  if (matches.length !== 1) return;
  const [{ 0: display, index }] = matches;
  const amount = display.replace(/\s*\+?\s*(?:years?|yrs?|年)$/i, '').toLowerCase();
  const value = /^\d/.test(amount) ? Number(amount) : Math.max(NUMBERS.indexOf(amount), DIGITS.indexOf(amount.replace('两', '二')));
  const before = text.slice(0, index).trim().replace(/^(?:required|minimum|requirements?|要求|最低要求)\s*[:：]\s*/i, '');
  if (/[零一二两三四五六七八九十百-]$/.test(before)) return;
  const after = text.slice(index + display.length).trim().replace(/^(?:['’]\s*|of\s+|及?以上\s*)/i, '');
  let subject;
  const prefix = after.match(/^(.{0,64}?)(?:\bexperience\b|经验)/i);
  const previous = before.match(/^(.{1,60}?)\s*(?:[:：]|经验|\()\s*(?:至少|要求|at least)?$/i)?.[1];
  if (prefix) {
    const rest = after.slice(prefix[0].length).trim();
    const following = rest.match(/^(?:in|with|using|of|as)\s+([^,;!?]{1,60})/i)?.[1];
    if (!following && rest && !/^(?:(?:is )?required\b|[.,，。;；)])/i.test(rest)) return;
    subject = following || prefix[1] || previous || '';
  } else {
    // A short named skill can be written as “Python (2 years)” or “2 years of Python”.
    if (previous && /^(?:\)|[.,，。;；]|$|及?以上|required\b)/i.test(after)) subject = previous;
    else subject = text.slice(index + display.length).match(/^\s+of\s+([\w+#.-]{1,32})(?:\s+required)?[.]?$/i)?.[1];
    if (!subject) return;
  }
  const key = subject.toLowerCase().trim().replace(/\s+(?:is\s+)?required[. ]*$/, '').replace(/[.。]$/, '')
    .replace(/^(?:(?:professional|work|relevant|hands-on)(?:\s+|$)|工作$)/, '').replace(/\s+/g, ' ').trim();
  if (/\b(?:and|or)\b|[,，、;；]/i.test(key)) return;
  return { key: 'years:' + key, value, display };
}

const LANGUAGES = [
  ['english', '英语', '英文'], ['french', '法语'], ['german', '德语'], ['spanish', '西班牙语'],
  ['italian', '意大利语'], ['chinese', '中文', '汉语'], ['japanese', '日语'], ['korean', '韩语'],
];
const CEFR = ['a1', 'a2', 'b1', 'b2', 'c1', 'c2'];

function languageLevel(text) {
  if (/\b(?:speaking|listening|writing|reading|speakers?|course|teaching)\b|口语|听力|写作|阅读|课程|教学/i.test(text)) return;
  const matches = [...text.matchAll(/\b[abc][12]\b/gi)];
  if (matches?.length !== 1) return;
  const languages = LANGUAGES.map(names => names.find(name => text.toLowerCase().includes(name)));
  const [name, second] = languages.filter(Boolean);
  if (!name || second) return;
  const [{ 0: display, index }] = matches;
  const at = text.toLowerCase().indexOf(name);
  const between = at < index ? text.slice(at + name.length, index) : text.slice(index + 2, at);
  if (between.replace(/\b(?:at least|at|cefr|level|minimum|proficiency|in|of|must be)\b|要求|达到|最低|不低于|水平|[\s:：()≥-]/gi, '')) return;
  return { key: 'cefr:' + languages.indexOf(name), value: CEFR.indexOf(display.toLowerCase()), display };
}

function score(text) {
  if (text.match(/\b(?:IELTS|TOEFL)\b|雅思|托福/gi)?.length !== 1) return;
  if (/\b(?:speaking|listening|writing|reading|section|each)\b|单项|口语|听力|写作|阅读/i.test(text)) return;
  const m = text.match(/(?:\b(?:IELTS|TOEFL)\b|雅思|托福)\s*(?:iBT\s*)?(?:overall\s*|总分\s*)?(?:score\s*(?:of\s*)?)?(?:[:：≥]|>=|at least|最低|不低于|达到)?\s*(\d{1,3}(?:\.\d+)?)(?!\d|\.\d)/i);
  if (!m) return;
  const ielts = /ielts|雅思/i.test(m[0]);
  const value = Number(m[1]);
  if (ielts ? value > 9 || value % 0.5 : value < 7 || value > 120 || value % 1) return;
  return { key: ielts ? 'ielts' : 'toefl', value, display: m[1] };
}

// A listed degree by itself says nothing about the highest degree attained.
// It can corroborate a higher qualification, but never trigger a suggestion.
function degree(text, label) {
  if (/\b(?:pursuing|enrolled|in progress|student|incomplete|program|coursework)\b|在读|预计|肄业|攻读|研究生|同等/i.test(text)) return;
  const degrees = text.match(/\b(?:bachelor|master)(?:['’]?s)?\s+degree\b|\b(?:doctorate|phd)\b|本科|学士|硕士|博士/gi);
  if (degrees?.length !== 1) return;
  const [display] = degrees;
  const value = /bachelor|本科|学士/i.test(display) ? 1 : /master|硕士/i.test(display) ? 2 : 3;
  const explicit = /\bhighest (?:completed |earned )?(?:degree|qualification|level of education)\b|最高(?:学历|学位)/i.test(label + ' ' + text);
  return { key: 'degree', value, display, explicit };
}

function gpa(text) {
  if (text.match(/\bGPA\b/gi)?.length !== 1 || /\b(?:major|term|semester|weighted|unweighted)\b/i.test(text)) return;
  const match = text.match(/\bGPA\b\s*(?:of|at least|[:：≥]|>=)?\s*((\d(?:\.\d+)?)\s*\/\s*([45](?:\.0+)?))(?!\d|\.\d)/i);
  if (!match || Number(match[2]) > Number(match[3])) return;
  return { key: 'gpa:' + Number(match[3]), value: Number(match[2]), display: match[1] };
}

// Ladder tiers are comparable only on the same server and queue. Do not
// compare LP, individual divisions within a tier, or stats in an unrelated game.
const TIERS = [
  ['黑铁', 'iron'], ['青铜', 'bronze'], ['白银', 'silver'], ['黄金', 'gold'], ['铂金', 'platinum'],
  ['翡翠', 'emerald'], ['钻石', 'diamond'], ['超凡大师', '大师', 'master'], ['傲世宗师', '宗师', 'grandmaster'],
  ['最强王者', '王者', 'challenger'],
];
const TIER = new RegExp(TIERS.flat().map(name => /[a-z]/.test(name) ? '\\b' + name + '\\b' : name).join('|'), 'gi');
const SERVER = /韩服|国服|日服|台服|美服|欧服|\b(?:kr|na|euw|eune|jp)\b/gi;

function rank(text, label) {
  const context = label + ' ' + text;
  const servers = new Set(context.toLowerCase().match(SERVER));
  const tiers = text.match(TIER);
  if (servers.size !== 1 || tiers?.length !== 1 || /\bdegree\b|学位|王者荣耀/i.test(context)) return;
  const solo = /单\s*[/／]?\s*双排|单排|\bsolo\b/i.test(context);
  const flex = /灵活|\bflex\b/i.test(context);
  if (solo && flex) return;
  if (!solo && !flex && !/服|段位|排位|\brank(?:ed)?\b/i.test(context)) return;
  const [tier] = tiers;
  const division = text.slice(text.indexOf(tier) + tier.length).match(/^\s*(?:IV|I{1,3})\b/i)?.[0];
  const display = tier + (division ?? '');
  const value = TIERS.findIndex(names => names.includes(tier.toLowerCase()));
  return { key: 'rank:' + [...servers][0], queue: solo ? 'solo' : flex ? 'flex' : '', value, display };
}

function* measurements(line, label = '') {
  if (line.length > 360) return;
  const tier = rank(line, label);
  if (tier) yield tier;
  const grade = gpa(line);
  if (grade) yield grade;
  const education = degree(line, label);
  if (education) yield education;
  if (RANGE.test(line)) return;
  // A standalone heading can name the measurement that follows, e.g. IELTS / 6.5.
  const heading = label.trim().toLowerCase();
  for (const read of [tenure, score, languageLevel]) {
    const useHeading = (read === score && /^(?:ielts|toefl|雅思|托福)$/.test(heading)) ||
      (read === languageLevel && LANGUAGES.some(names => names.includes(heading)));
    const measurement = read(useHeading ? heading + ' ' + line : line);
    if (measurement) yield measurement;
  }
}

export function findJobGaps(jobDescription, targets) {
  const criteria = new Map();
  for (const requirement of requirements(jobDescription)) {
    for (const measure of measurements(requirement)) {
      // Different thresholds for the same skill may belong to different roles.
      const old = criteria.get(measure.key);
      if (old === null || (old && (old.value !== measure.value || old.queue !== measure.queue))) {
        criteria.set(measure.key, null);
      } else {
        criteria.set(measure.key, { ...measure, requirement });
      }
    }
  }
  if (!criteria.size) return [];
  const findings = [];
  const satisfied = new Set();
  for (const { id, label, text, kind } of targets) {
    if (UNCERTAIN.test(label)) continue;
    for (const evidence of sentences(text)) {
      if (UNCERTAIN.test(evidence) || THIRD_PARTY.test(evidence)) continue;
      for (const listed of measurements(evidence, label)) {
        const required = criteria.get(listed.key);
        if (!required || (required.queue && required.queue !== listed.queue)) continue;
        if (listed.value >= required.value) {
          satisfied.add(listed.key);
          continue;
        }
        // A lower bound may establish that a minimum is met but never that it is missed.
        if (listed.explicit === false || LOWER_BOUND.test(evidence)) continue;
        const { requirement } = required;
        const reason = /\p{Script=Han}/u.test(requirement)
          ? `简历列出的“${listed.display}”低于岗位要求的“${required.display}”。调整展示方式不会改变申请条件。`
          : `The listed value (${listed.display}) is below the required level (${required.display}). Changing emphasis does not change eligibility.`;
        const suggestion = kind === 'section' && listed.key.startsWith('rank:') ? 'hide' : 'soften';
        findings.push({ key: listed.key, gap: { id, requirement, evidence, reason, suggestion,
          requiredValue: required.display, listedValue: listed.display } });
      }
    }
  }
  const gaps = new Map();
  for (const { key, gap } of findings) {
    if (!satisfied.has(key) && !gaps.has(gap.id)) gaps.set(gap.id, gap);
  }
  return [...gaps.values()];
}
