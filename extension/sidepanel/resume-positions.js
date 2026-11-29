const ARCHIVE_KINDS = new Set(['draft', 'legacy']);
const SLUG = /^[a-z0-9][a-z0-9-]*$/i;
const GENERATED_FILENAME = /^resume-([a-z0-9][a-z0-9-]*)\.(?:pdf|tex)$/i;
const FILENAME = /^[^/\\:\u0000-\u001f\u007f]+\.(?:pdf|tex)$/i;
const NAMES = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

function text(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
}

function normalized(value) {
  return text(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
}

function filename(item) {
  return [item.filename, item.name].find((value) => typeof value === 'string' && FILENAME.test(value)) || '';
}

function archiveEntry(item) {
  const companyName = text(item.companyName);
  const jobTitle = text(item.jobTitle);
  const slug = typeof item.positionSlug === 'string' && SLUG.test(item.positionSlug) ? item.positionSlug.toLowerCase() :
    GENERATED_FILENAME.exec(filename(item))?.[1].toLowerCase() || '';
  const backendKey = typeof item.positionKey === 'string' && item.positionKey ? 'position:' + item.positionKey : '';
  // Older companion responses carried saved names but no position fields.
  const metadataKey = !Object.hasOwn(item, 'positionSlug') && companyName && jobTitle
    ? 'metadata:' + JSON.stringify([normalized(companyName), normalized(jobTitle)]) : '';
  return { item, companyName, jobTitle, slug, key: backendKey || metadataKey };
}

function byDate(a, b, direction = -1) {
  const first = Date.parse(a.updatedAt);
  const second = Date.parse(b.updatedAt);
  if (!Number.isFinite(first)) return Number.isFinite(second) ? 1 : 0;
  if (!Number.isFinite(second)) return -1;
  return direction * (first - second);
}

function byKey(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function archiveOrder(first, second) {
  return byDate(first.item, second.item) ||
    Number(Boolean(second.item.canLoad)) - Number(Boolean(first.item.canLoad)) ||
    Number(Boolean(second.key)) - Number(Boolean(first.key)) ||
    byKey(first.item.id, second.item.id);
}

function labelFromSlug(slug) {
  return slug.split('-').filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
}

export function safeHttpUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : '';
  } catch {
    return '';
  }
}

export function displayUrlHost(value) {
  const safe = safeHttpUrl(value);
  if (!safe) return '';
  try {
    return new URL(safe).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

export function groupResumePositions(items) {
  const entries = items.filter((item) => ARCHIVE_KINDS.has(item?.kind) && typeof item.id === 'string' && item.id)
    .map(archiveEntry);
  const keysBySlug = new Map();
  for (const { key, slug } of entries) {
    if (!key || !slug) continue;
    if (!keysBySlug.has(slug)) keysBySlug.set(slug, new Set());
    keysBySlug.get(slug).add(key);
  }

  const membersByKey = new Map();
  for (const entry of entries) {
    const matches = keysBySlug.get(entry.slug);
    const match = matches?.size === 1 ? matches.values().next().value : '';
    const key = entry.key || match || 'archive:' + entry.item.id;
    if (!membersByKey.has(key)) membersByKey.set(key, []);
    membersByKey.get(key).push(entry);
  }

  const groups = [...membersByKey].map(([key, members]) => {
    members.sort(archiveOrder);
    const representative = members.find((entry) => entry.key && entry.companyName && entry.jobTitle) || members[0];
    const { item, companyName, jobTitle, slug } = representative;
    const label = [companyName, jobTitle].filter(Boolean).join(' · ');
    const name = label || labelFromSlug(slug) || filename(item) || 'Archived resume';
    const sourceUrl = members.map((entry) => safeHttpUrl(entry.item.sourceUrl)).find(Boolean) || '';
    return {
      key, name, companyName, jobTitle, sourceUrl,
      updatedAt: members[0].item.updatedAt || '',
      archives: members.map((entry) => entry.item),
    };
  });
  return filterResumePositions(groups);
}

export function filterResumePositions(groups, query = '', sort = 'newest') {
  const words = normalized(query).split(' ').filter(Boolean);
  const matches = groups.filter((group) => {
    if (!words.length) return true;
    const archiveNames = group.archives.flatMap((item) => [item.companyName, item.jobTitle, filename(item), safeHttpUrl(item.sourceUrl)]);
    const searchText = [group.companyName, group.jobTitle, group.name, ...archiveNames].map(normalized).join(' ');
    return words.every((word) => searchText.includes(word));
  });
  return matches.sort((a, b) => {
    const nameOrder = NAMES.compare(a.name, b.name) || byKey(a.key, b.key);
    if (sort === 'name') return nameOrder;
    if (sort === 'name-desc') return NAMES.compare(b.name, a.name) || byKey(a.key, b.key);
    return byDate(a, b, sort === 'oldest' ? 1 : -1) || nameOrder;
  });
}
