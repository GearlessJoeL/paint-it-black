// Saved experiences stay on this device. Only perform edits whose meaning can
// be preserved mechanically; more involved rewrites go through the chat editor.
// Only a complete editing direction is removable. A suffix containing additional
// facts must remain available for review or a model-assisted rewrite.
const editingRequest = /^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:add|include|put|insert|mention|move|work|write)\s+(?:this|that|it|these|those)(?:\s+(?:experience|facts?|details?|points?|bullets?|sentences?))?(?:\s+(?:in(?:to)?|to|on|under)\s+(?:(?:my|the|this|that|our)\s+)?(?:r[ée]sum[ée]|cv|highlights?|summary|(?:technical )?skills|(?:work|professional) experience|experience section|(?:(?:first|second|third|last) )?bullet))?[.!?]*$/iu;
const chineseEditingRequest = /^(?:请|請)?(?:帮我|幫我)?(?:(?:把|将|將)?(?:这|這|那)(?:条|條|段|些|个|個|句|点|點)?(?:经历|經歷|内容|內容|话|話|信息|句子)?)?(?:加(?:入|到|进|進)|添加到|写入|寫入|写进|寫進|放进|放進|补充到|補充到)(?:我的|这份|這份)?(?:简历|簡歷|履歷|工作经历|工作經歷|技能|亮点|亮點)(?:里|裡|中)?[。！？.!?]*$/u;

export function isExperienceEditInstruction(clause) {
  const trimmed = clause.trim();
  return editingRequest.test(trimmed) || chineseEditingRequest.test(trimmed);
}
const uncertainEnglish = /\b(?:i|we)\s+(?:wish|hope|plan|want|would|could|might|will|didn['’]t|did\s+not|never)|\b(?:can|could|would)\s+you\b|\b(?:please|add this|on my resume|to (?:the|my) r[ée]sum[ée])\b|[?？]/iu;
const namedTools = new Map(Object.entries({
  terraform: 'Terraform', terrafrom: 'Terraform', kubernetes: 'Kubernetes', k8s: 'Kubernetes', dynamodb: 'DynamoDB',
  excel: 'Excel', sql: 'SQL', postgres: 'Postgres', postgresql: 'PostgreSQL', python: 'Python',
  javascript: 'JavaScript', typescript: 'TypeScript', github: 'GitHub',
}));

// These forms allow "used <tool> to <action>" to lead with the work performed.
// Unrecognized actions keep the author's original verb ("Used").
const pastActions = new Map(Object.entries({
  analyze: 'Analyzed', automate: 'Automated', build: 'Built', compile: 'Compiled',
  coordinate: 'Coordinated', create: 'Created', design: 'Designed', develop: 'Developed',
  document: 'Documented', initialize: 'Initialized', maintain: 'Maintained', manage: 'Managed',
  monitor: 'Monitored', organize: 'Organized', prepare: 'Prepared', provision: 'Provisioned',
  reconcile: 'Reconciled', review: 'Reviewed', schedule: 'Scheduled', test: 'Tested', track: 'Tracked',
}));

export function experienceWordingMode(entry) {
  return entry.wordingMode ?? (['active-resume', 'commented-resume'].includes(entry.source) ? 'exact' : 'polish');
}

export function experienceResumeWording(entry, target = {}) {
  if (experienceWordingMode(entry) === 'exact') return entry.text.trim();
  if (typeof entry.formattedText === 'string' && entry.formattedText.trim()) return entry.formattedText.trim();
  return formatExperienceWording(entry.text, target);
}

export function formatExperienceWording(text, { organization = '', sampleText = '' } = {}) {
  const note = String(text ?? '').trim().replace(/\s+/gu, ' ');
  if (!note) return '';
  // Sentence boundaries must not split technology names, decimals or initials.
  const clauses = note.split(/(?<=[.!?。！？])\s+(?=\S)|(?<=[。！？])(?=[\p{Script=Han}])/u);
  const prose = [];
  for (let clause of clauses) {
    clause = clause.replace(/^(?:by the way|btw)[,，]?\s+/iu, '');
    if (/\b(?:kinda|sorta|stuff like|sort of|kind of|wanna|gonna|idk|tbh)\b/iu.test(clause)) return '';
    if (isExperienceEditInstruction(clause)) continue;
    // Also recognize a trailing directive separated by a comma or semicolon.
    const suffix = clause.match(/[,;，；]\s*([^,;，；]+)$/u);
    if (suffix && isExperienceEditInstruction(suffix[1])) clause = clause.slice(0, suffix.index);
    if (uncertainEnglish.test(clause) || /(?:帮我|幫我|请把|請把|加到简历|加到簡歷)/u.test(clause)) return '';
    const role = clause.match(/^(?:at|while (?:working )?at)\s+([^,;]{1,100}?)(?:,\s*|\s+(?=(?:I|we)\b))/iu);
    const namedOwner = role && role[1].trim().toLowerCase() === organization.trim().toLowerCase();
    if (namedOwner) clause = clause.slice(role[0].length);
    // "At peak demand, coordinated …" is already resume prose. An ambiguous
    // employer followed by a personal account needs attribution in chat.
    if (role && !namedOwner && /^(?:I|we)\b/iu.test(clause.slice(role[0].length))) return '';
    const preface = /^I\s+(?:also\s+)?/iu;
    const fromFirstPerson = preface.test(clause);
    if (fromFirstPerson) {
      clause = clause.replace(preface, '');
      // Keep contribution boundaries ("helped", "supported") and tense. A
      // copula, an auxiliary, or a second subject needs a real editorial pass.
      if (/^(?:am|was|were|have|had|got|do|did|can|could|would|might|will|think|guess)\b/iu.test(clause)) return '';
    }
    if (/\b(?:I(?!\/O\b)|we|my|our|me)\b/iu.test(clause) || /^(?:i['’]|we['’]|wanna\b|gonna\b)/iu.test(clause)) return '';
    if (/\p{Script=Han}/u.test(clause) && sampleText && /[a-z]{3}/iu.test(sampleText) &&
        !/\p{Script=Han}/u.test(sampleText)) return '';
    if (/^(?:我|我们|我們|j['’]ai\b|je\s+|nous\s+|yo\s+|ich\s+|wir\s+)/iu.test(clause) ||
        /(?:à mon cv|a mi (?:cv|currículum)|in meinen lebenslauf)/iu.test(clause)) return '';
    clause = clause.replace(/\b[\w]+\b/gu, (word) => namedTools.get(word.toLowerCase()) || word);
    if (fromFirstPerson || namedOwner) {
      // Move only a single tool name, so a qualifying clause or a second
      // independent action cannot acquire the wrong scope.
      const used = /^used\s+([\p{L}\d.+#-]+)\s+to\s+(\w+)\s+(.+?)[.!]?$/iu.exec(clause);
      if (used && pastActions.has(used[2].toLowerCase()) &&
          !/[;:]/u.test(used[3]) && !/\b(?:before|after|while|because|but|then)\b/iu.test(used[3]) &&
          !/\b(?:and|or)\s+(?:\w+(?:ed|ing)|built|wrote|ran|led|made|sent|sold|taught|took|spoke|gave)\b/iu.test(used[3])) {
        clause = pastActions.get(used[2].toLowerCase()) + ' ' + used[3] + ' using ' + used[1];
      }
    }
    clause = clause.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase()).trim();
    if (!clause) continue;
    prose.push(/[.!?。！？]$/u.test(clause) ? clause : clause + (/\p{Script=Han}/u.test(clause) ? '。' : '.'));
  }
  return prose.join(' ');
}
