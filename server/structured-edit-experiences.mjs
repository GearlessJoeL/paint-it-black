import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ExperienceLibrary, ExperienceLibraryError, experienceTargets } from './experience-library.mjs';
import { extractLatexSlots, hasNewRedactionPlaceholders, isResumeOverviewSection } from './latex-slots.mjs';
import { experienceResumeWording } from '../extension/shared/experience-wording.js';

const OFFER_TTL_MS = 15 * 60_000;
const MAX_OFFERS = 128;
const SESSION_KEY = /^[a-z0-9_-]{8,100}$/i;
const OFFER_TOKEN = /^[a-z0-9_-]{32}$/i;
const SEPARATOR = ' · ';
const offersByRegistry = new WeakMap();

function normalized(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function anchorLabel(text) {
  // Match old display text to the same readable phrase without changing
  // the historical hashes used by the persisted experience library.
  return normalized(text.replace(/~/g, ' ')).replace(/\s+(?=[,.;:!?%…，。！？：；])/gu, '');
}

function label(...parts) {
  return parts.filter(Boolean).join(SEPARATOR);
}

function exactValue(values) {
  return values?.length === 1 ? values[0] : null;
}

function indexBy(values, getKey) {
  const index = new Map();
  for (const value of values) {
    const key = getKey(value);
    if (!key) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(value);
  }
  return index;
}

function roleLabel({ section, role }) {
  return anchorLabel(label(section, role.organization, role.dates, role.title));
}

export function structuredExperienceTargets(masterTex, descriptor) {
  const masterTargets = experienceTargets(masterTex);
  const slots = new Map(extractLatexSlots(masterTex).slots.map((slot) => [slot.id, slot]));
  const existing = indexBy(masterTargets.filter(({ kind }) => kind !== 'overview').map((target) =>
    ({ ...target, roleScoped: slots.get(target.slotId)?.label.includes(SEPARATOR) })), ({ label }) => anchorLabel(label));
  const masterOverviews = indexBy(masterTargets.filter(({ kind }) => kind === 'overview'), ({ label }) => normalized(label));
  const currentOverviews = indexBy((descriptor?.sections || []).filter(({ kind }) => kind === 'overview'), ({ name }) => normalized(name));
  const current = (descriptor?.targets || []).filter(({ operation }) => operation !== 'add_skills');
  const roles = indexBy(current.filter(({ role, roleId }) => role && roleId), roleLabel);
  const matching = new Map();

  for (const target of current) {
    const { id: targetId, role, roleId, operation, section, text } = target;
    let owner;
    if (role && roleId) {
      const key = roleLabel(target);
      const roleIds = new Set(roles.get(key).map((entry) => entry.roleId));
      if (roleIds.size === 1) owner = exactValue(existing.get(key)?.filter(({ roleScoped }) => roleScoped));
    } else if (isResumeOverviewSection(section)) {
      const scope = normalized(section);
      const currentSection = exactValue(currentOverviews.get(scope));
      if (currentSection?.targetIds.includes(targetId)) owner = exactValue(masterOverviews.get(scope));
    } else if (operation === 'rewrite_bullet') {
      owner = exactValue(existing.get(anchorLabel(label(section, text)))?.filter(({ roleScoped }) => !roleScoped));
    }
    if (owner) matching.set(targetId, { targetId, targetKey: owner.key, roleId: roleId || null, section, label: owner.label });
  }
  return [...matching.values()];
}

function masterHash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function pruneOffers(offers, now) {
  for (const [token, offer] of offers) {
    if (offer.expiresAt <= now && !offer.pending) offers.delete(token);
  }
}

export function issueExperienceToken(registry, { sessionKey, config, masterPath, masterTex, targetKey, text, revision }) {
  if (typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey) || !config?.dataDir || !config.resumeRepoDir ||
      typeof masterPath !== 'string' || typeof masterTex !== 'string' || typeof text !== 'string' ||
      !text.trim() || text.length > 1200 || /[\u0000-\u001f\u007f-\u009f]/u.test(text) || hasNewRedactionPlaceholders('', text) ||
      !experienceTargets(masterTex).some(({ key }) => key === targetKey)) return '';

  const approved = path.resolve(masterPath);
  let realMaster;
  try {
    realMaster = realpathSync(approved);
    if (path.dirname(realMaster) !== realpathSync(config.resumeRepoDir) || !lstatSync(approved).isFile()) return '';
  } catch {
    return '';
  }
  const dataDir = path.resolve(config.dataDir);
  const snapshot = masterHash(masterTex);
  const fingerprint = masterHash(JSON.stringify([sessionKey, dataDir, approved, realMaster, snapshot,
    targetKey, normalized(text), revision || '']));
  let offers = offersByRegistry.get(registry);
  if (!offers) offersByRegistry.set(registry, offers = new Map());
  const now = Date.now();
  pruneOffers(offers, now);
  for (const [token, existing] of offers) {
    if (existing.fingerprint === fingerprint && existing.expiresAt > now) return token;
  }
  if (offers.size >= MAX_OFFERS) {
    const evictable = [...offers].find(([, entry]) => !entry.pending);
    if (!evictable) return '';
    offers.delete(evictable[0]);
  }
  const token = randomBytes(24).toString('base64url');
  offers.set(token, {
    sessionKey, fingerprint, expiresAt: now + OFFER_TTL_MS,
    payload: { dataDir, approved, realMaster, snapshot, targetKey, text },
  });
  return token;
}

function unavailable() {
  return new ExperienceLibraryError('This experience can no longer be saved from this edit.', 409);
}

async function readIssuedMaster({ approved, realMaster, snapshot }) {
  try {
    if (await fs.realpath(approved) !== realMaster || !(await fs.lstat(approved)).isFile()) throw unavailable();
    const bytes = await fs.readFile(approved);
    if (masterHash(bytes) !== snapshot) throw unavailable();
    return bytes.toString('utf8');
  } catch {
    throw unavailable();
  }
}

async function persistOffer(payload) {
  const { dataDir, approved, targetKey, text } = payload;
  const library = new ExperienceLibrary({ dataDir });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const tex = await readIssuedMaster(payload);
    const view = await library.review(approved, tex);
    const scope = new Map(view.targets.map(({ key, overviewKey }) => [key, overviewKey || key]));
    if (!scope.has(targetKey)) throw unavailable();
    const existing = view.entries.find((entry) => scope.get(entry.targetKey) === scope.get(targetKey) && normalized(entry.text) === normalized(text));
    if (existing && experienceResumeWording(existing, view.targets.find(({ key }) => key === existing.targetKey)) === text) {
      return { ok: true };
    }
    try {
      await library.mutate(approved, tex, {
        action: 'save', master: view.master, revision: view.revision, text, wordingMode: 'exact',
        ...(existing ? { id: existing.id } : { source: 'chat', targetKey }),
      });
      return { ok: true };
    } catch (error) {
      if (!(error instanceof ExperienceLibraryError) || error.statusCode !== 409 || attempt === 2) throw error;
    }
  }
}

export async function saveChatExperience(registry, body) {
  const { token, sessionKey } = body || {};
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) =>
    key !== 'token' && key !== 'sessionKey') || typeof token !== 'string' || !OFFER_TOKEN.test(token) ||
    typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey)) throw unavailable();
  const offers = offersByRegistry.get(registry);
  if (!offers) throw unavailable();
  const now = Date.now();
  pruneOffers(offers, now);
  const offer = offers.get(token);
  if (offer?.sessionKey !== sessionKey || offer.expiresAt <= now) throw unavailable();
  if (offer.pending) return offer.pending;
  if (!offer.payload) return { ok: true };
  offer.pending = persistOffer(offer.payload);
  try {
    const result = await offer.pending;
    delete offer.payload;
    return result;
  } finally {
    delete offer.pending;
  }
}
