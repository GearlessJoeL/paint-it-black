import { ExperienceLibraryError } from './experience-library-error.mjs';
import { changesExperienceMeasurements, changesExperienceTechnicalTerms } from './structured-edit-evidence.mjs';

const COLLABORATION = /\b(?:we|help(?:ed|ing)?|assist(?:ed|ing)?|contribut(?:ed|ing|ion)|collaborat\w*|partner(?:ed|ing)|participat\w*|joint(?:ly)?|co[- ]?(?:led|developed|built|authored|designed)|work(?:ed|ing)\s+alongside)\b|协助|協助|协作|協作|参与|參與|合作|帮忙|幫忙|帮助|幫助|我们|我們/iu;
const WITH_PEOPLE = /\bwith\s+(?:(?:a|an|the|my|our|their|another|other|multiple|several)\s+)?(?:(?:cross[- ]functional|engineering|product|design|platform|security|support|senior|external|partner)\s+){0,2}(?:teams?|colleagues?|teammates?|co[- ]?workers?|engineers?|developers?|designers?|managers?|analysts?|stakeholders?|clients?|vendors?|people)\b/iu;
const WORKED_WITH_PEOPLE = new RegExp(`\\bwork(?:ed|ing)?\\s+${WITH_PEOPLE.source}`, 'iu');
const SHARED_WORDING = /\b(?:support(?:ed|ing)|as part of\s+(?:a|the)\s+team)\b|支持|配合|团队共同|團隊共同/iu;
const NON_PERSONAL_ACTOR = /\b(?:my|our|the)\s+(?:manager|supervisor|team lead|colleague|teammate|co[- ]?worker|boss)\s+((?:(?!\s+(?:and|but|while)\s+(?:i|we)\b)[^,.;!?])+)|(?:我的|我们的|我們的)?(?:同事|上司|主管|经理|經理)(?:(?!(?:但|而|同时|同時)\s*(?:我|我们|我們))[^,.;!?，。！？；])*/giu;
const NEGATIVE_OWNERSHIP = /\b(?:did\s+not|didn['’]t|do\s+not|don['’]t|never|without|not|wasn['’]t|was\s+not)\s+(?:(?:the|directly|personally|solely)\s+)?(?:own\w*|lead(?:er|ing|s)?|led|(?:be\s+)?in\s+charge|(?:be\s+)?responsible|overse\w*|oversaw|manag\w*)\b|(?:没有|沒有|并未|並未|不|没|沒|未曾)(?:负责|負責|领导|領導|主导|主導|带领|帶領|统筹|統籌)/giu;
const LEADERSHIP = /\b(?:(?:co[- ]?)?(?:led|lead(?:s|ing)?)(?!\s+(?:times?|to)\b)|headed|spearhead(?:ed|ing)?|direct(?:ed|ing)|overse(?:e|en|eing|es)|oversaw|supervis(?:ed|ing))\b|领导|領導|主导|主導|带领|帶領|统筹|統籌/iu;
const OWNERSHIP = /\b(?:owned|owning|took ownership|ownership of|(?:was|were) responsible for|in charge of|managed\s+(?:the\s+)?(?:team|project|rollout|initiative|program))\b|全权负责|全權負責|独立负责|獨立負責|负责|負責/iu;
const SOLE_OWNERSHIP = /\b(?:single[- ]handedly|solely responsible|sole owner|independently owned|end-to-end ownership)\b|全权负责|全權負責|独立负责|獨立負責/iu;
const EXPLICIT_ORGANIZATION = /(?<![\p{L}])(?:[Aa]t|[Ww]hile\s+(?:working\s+)?at)\s+([A-Z][\p{L}\p{N}.'&-]*(?:\s+(?:[A-Z][\p{L}\p{N}.'&-]*|&)){0,5})(?=\s*[,;.!?，；。！？]|\s+(?:I|we)\b|$)/gu;
const EVENT_ACTIVITY = /\b(?:present(?:ed|ing)|spoke|speaking|attend(?:ed|ing)|exhibit(?:ed|ing)|(?:gave|delivered)\s+(?:an?|the)\s+(?:talk|presentation|keynote))\b[^,.;!?，。！？；]*$/iu;
const PERCENTILE_LABEL = /^p\s*\d{1,3}(?:\.\d+)?[.!]?$/iu;
const OUTCOME = /\b(?:improv\w*|increas\w*|reduc\w*|decreas\w*|enhanc\w*|accelerat\w*|boost\w*|eliminat\w*|prevent\w*|faster|easier|better|rais(?:ed|ing)|lower(?:ed|ing)|cut(?:ting)?\s+(?:p\d+\s+)?(?:down|costs?|spend(?:ing)?|time|latency|errors?)|sav(?:ed|ings?)|(?:result(?:ed|ing)\s+in)|(?:led|leading)\s+to|(?:drove|driving)\s+(?:higher|lower|better)|(?:get|got|went|bring|brought)\s+(?:\w+\s+){0,3}(?:up|down)|fell|rose)\b|改善|提升|提高|降低|缩短|縮短|节省|節省|减少|減少|增加|下降|上升|降到|降至|升到|升至|更快|更容易/iu;
const INFORMAL_OUTCOME = /\b(?:(?:sped|speed(?:ing|s)?)\s+up|cut(?:ting)?\s+(?:[\p{L}\p{N}-]+\s+){1,3}times?)\b/iu;
const UNFINISHED = /\b(?:plan(?:ned|ning)?\s+to|hop(?:e|ed|ing)\s+to|intend(?:ed|ing)?\s+to|started\s+to|started\s+\w+ing|in\s+progress|not\s+yet|(?:haven['’]t|have\s+not)\s+finished)\b|计划|計劃|打算|正在|尚未|还未|還未/iu;
const DECLINED_OUTCOME = /\b(?:did\s+not|didn['’]t|never)\s+(?:(?!\b(?:but|however)\b)[^,.;!?]){0,64}?\b(?:measure|track|verify|prove|observe|improve|increase|reduce|decrease|cut|speed\s+up|save|ship|deploy|release|launch)\s+[^,.;!?]+/giu;
const DEPLOYMENT = /\b(?:deploy(?:ed|ing)|rolled\s+out|roll(?:ing)?\s+out|launch(?:ed|ing)|releas(?:ed|ing)|shipp(?:ed|ing)|(?:went|put\s+(?:it|\w+))\s+live|(?:supported|helped\s+with)\s+(?:the\s+)?rollout)\b|部署了?|发布|發佈|上线|上線/iu;
const OBSERVATION = /\b(?:shadowed|sat\s+in\s+on|observed|watched\s+(?:\w+\s+){0,6}(?:discussion|demo|workshop|tutorial|presentation))\b|旁听|旁聽|观摩|觀摩/iu;
const ATTRIBUTION_WORDS = /[a-z][a-z-]{3,}/giu;
const FREQUENCIES = [
  /\b(?:daily|(?:every|each|once a|per)\s+day)\b|每天|每日/iu,
  /\b(?:nightly|(?:every|each|once a|per)\s+night)\b|每晚|每夜/iu,
  /\b(?:weekly|(?:every|each|once a|per)\s+week)\b|每周|每週/iu,
  /\b(?:monthly|(?:every|each|once a|per)\s+month)\b|每月/iu,
  /\b(?:quarterly|(?:every|each|once a|per)\s+quarter)\b|每季/iu,
  /\b(?:annually|yearly|(?:every|each|once a|per)\s+year)\b|每年/iu,
];

function organizationKey(name) {
  return name.normalize('NFKC').toLowerCase()
    .replace(/[.,]/gu, '').replace(/\s+/gu, ' ').trim()
    .replace(/\s+(?:incorporated|inc|corporation|corp|llc|ltd|limited|gmbh|plc)$/u, '');
}

function explicitlyNamedOrganizations(text) {
  return [...text.matchAll(EXPLICIT_ORGANIZATION)]
    .filter((match) => {
      const [phrase, name] = match;
      return !PERCENTILE_LABEL.test(name) &&
        (/^while\s/iu.test(phrase) || !EVENT_ACTIVITY.test(text.slice(0, match.index)));
    })
    .map(([, organization]) => organizationKey(organization));
}

function hasOutcome(text) {
  return OUTCOME.test(text) || INFORMAL_OUTCOME.test(text);
}

function checkContribution(source, candidate) {
  const ownSource = source.replace(NON_PERSONAL_ACTOR, '').replace(NEGATIVE_OWNERSHIP, '');
  const ownCandidate = candidate.replace(NON_PERSONAL_ACTOR, '').replace(NEGATIVE_OWNERSHIP, '');
  const shared = COLLABORATION.test(ownSource) || WORKED_WITH_PEOPLE.test(ownSource);
  return (shared && !COLLABORATION.test(ownCandidate) && !SHARED_WORDING.test(ownCandidate) && !WITH_PEOPLE.test(ownCandidate)) ||
    (LEADERSHIP.test(ownCandidate) && !LEADERSHIP.test(ownSource)) ||
    (OWNERSHIP.test(ownCandidate) && !OWNERSHIP.test(ownSource) && !LEADERSHIP.test(ownSource)) ||
    (SOLE_OWNERSHIP.test(ownCandidate) && !SOLE_OWNERSHIP.test(ownSource));
}

function claimsThirdPartyWork(source, candidate) {
  const attributed = [...source.matchAll(NON_PERSONAL_ACTOR)];
  if (!attributed.length) return false;
  const ownSource = source.replace(NON_PERSONAL_ACTOR, '');
  if (!/[\p{L}\p{N}]/u.test(ownSource)) return true;
  const ownWords = new Set((ownSource.toLowerCase().match(ATTRIBUTION_WORDS) || []));
  const candidateWords = new Set((candidate.toLowerCase().match(ATTRIBUTION_WORDS) || []));
  return attributed.some(([, claim]) => [...new Set(claim?.toLowerCase().match(ATTRIBUTION_WORDS) || [])]
    .filter((word) => !ownWords.has(word) && candidateWords.has(word)).length >= 2);
}

export function validateExperienceRewrite({ text, formatted, target = {} }) {
  if (typeof text !== 'string' || !text.trim() || typeof formatted !== 'string' || !formatted.trim()) {
    throw new ExperienceLibraryError('Add a source note and a resume bullet before confirming the wording.', 422);
  }
  const source = text.normalize('NFKC');
  const candidate = formatted.normalize('NFKC');
  const organization = typeof target?.organization === 'string' ? organizationKey(target.organization) : '';
  if (organization && [...explicitlyNamedOrganizations(source), ...explicitlyNamedOrganizations(candidate)]
    .some((name) => name && name !== organization)) {
    throw new ExperienceLibraryError('The note or bullet names a different employer. Choose the matching resume target or clarify the attribution in your note.', 422);
  }
  if (checkContribution(source, candidate) || claimsThirdPartyWork(source, candidate) ||
      (OBSERVATION.test(source) && !OBSERVATION.test(candidate))) {
    throw new ExperienceLibraryError('The wording changes your contribution or ownership. Keep shared work collaborative and only include leadership stated in your note.', 422);
  }
  const ownAffirmativeWork = source.replace(NON_PERSONAL_ACTOR, '').replace(DECLINED_OUTCOME, '');
  if ((UNFINISHED.test(source) && !UNFINISHED.test(candidate)) ||
      (hasOutcome(candidate) && !hasOutcome(ownAffirmativeWork)) ||
      (DEPLOYMENT.test(candidate) && !DEPLOYMENT.test(ownAffirmativeWork))) {
    throw new ExperienceLibraryError('The wording adds an outcome or presents unfinished work as complete. Keep the results and status stated in your note.', 422);
  }
  if (changesExperienceMeasurements(source, candidate) ||
      FREQUENCIES.some((frequency) => frequency.test(source) !== frequency.test(candidate))) {
    throw new ExperienceLibraryError('The wording changes a number, unit, measurement, direction, or scope. Review your note and keep those details in the bullet.', 422);
  }
  if (changesExperienceTechnicalTerms(source, candidate)) {
    throw new ExperienceLibraryError('The wording changes a tool or named detail. Use the technologies and names supported by your note.', 422);
  }
}
