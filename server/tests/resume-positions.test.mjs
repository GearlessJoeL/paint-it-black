import assert from 'node:assert/strict';
import test from 'node:test';
import { filterResumePositions, groupResumePositions } from '../../extension/sidepanel/resume-positions.js';

function archive(id, overrides = {}) {
  return Object.freeze({ id, kind: 'draft', updatedAt: '2026-11-20T12:00:00Z', ...overrides });
}

test('groups the same position across workspaces and retains every archive ID', () => {
  const canonical = {
    companyName: 'Acme', jobTitle: 'Software Engineer', positionKey: 'acme-role', canLoad: true,
  };
  const current = archive('current', { ...canonical, positionSlug: 'acme-engineer', workspaceLabel: 'Current workspace' });
  const earlier = archive('earlier', { ...canonical, positionSlug: 'acme-software-engineer', workspaceLabel: 'Earlier import' });
  const legacy = archive('legacy', {
    kind: 'legacy', positionSlug: 'acme-software-engineer', canLoad: false,
    updatedAt: '2026-11-24T12:00:00Z', filename: 'resume-acme-software-engineer.pdf',
  });
  const inferred = archive('inferred', {
    positionSlug: 'acme-engineer', canLoad: true, companyName: 'Acme', jobTitle: 'Engineer',
  });
  const master = archive('master', { ...canonical, kind: 'master' });
  const loose = archive('loose', { ...canonical, kind: 'loose' });
  const input = Object.freeze([inferred, master, earlier, loose, legacy, current]);

  const [position, extra] = groupResumePositions(input);
  assert.equal(extra, undefined);
  assert.deepEqual([position.companyName, position.jobTitle, position.name], [
    'Acme', 'Software Engineer', 'Acme · Software Engineer',
  ]);
  assert.equal(position.updatedAt, legacy.updatedAt);
  assert.deepEqual(position.archives.map(({ id }) => id), ['legacy', 'current', 'earlier', 'inferred']);
  assert.equal(position.archives[0], legacy);
  assert.deepEqual(groupResumePositions([...input].reverse()), [position]);
});

test('keeps colliding known positions and their ambiguous archives separate', () => {
  const first = archive('first', {
    companyName: 'Acme', jobTitle: 'Software Engineer, Backend', positionKey: 'backend', positionSlug: 'acme-engineer',
  });
  const second = archive('second', {
    companyName: 'Acme', jobTitle: 'Software Engineer, Frontend', positionKey: 'frontend', positionSlug: 'acme-engineer',
  });
  const legacy = archive('legacy', { kind: 'legacy', filename: 'resume-acme-engineer.pdf' });
  const guessed = archive('guessed', {
    positionSlug: 'acme-engineer', companyName: 'Acme', jobTitle: 'Engineer', canLoad: true,
  });
  const result = groupResumePositions([first, guessed, second, legacy]);
  assert.equal(result.length, 4);
  assert.equal(new Set(result.map(({ key }) => key)).size, 4);
  assert.ok(result.every(({ archives }) => archives.length === 1));
  assert.deepEqual(groupResumePositions([legacy, second, guessed, first]), result);
});

test('older API responses use saved names and only safe generated filenames for matching', () => {
  const earlier = archive('earlier', {
    companyName: 'ACME', jobTitle: 'Support   Engineer', filename: 'resume-acme-support-engineer.tex',
  });
  const current = archive('current', {
    companyName: 'Acme', jobTitle: 'Support Engineer', filename: 'resume-acme-support-engineer.pdf',
    updatedAt: '2026-11-23T12:00:00Z',
  });
  const legacy = archive('legacy', { kind: 'legacy', filename: 'RESUME-ACME-SUPPORT-ENGINEER.PDF' });
  const unlinked = archive('unlinked', { kind: 'legacy', filename: 'resume-library-assistant.pdf' });
  const unsafe = archive('unsafe', { kind: 'legacy', filename: '/private/resume-acme-support-engineer.pdf' });
  const result = groupResumePositions([unsafe, current, legacy, unlinked, earlier]);

  assert.equal(result.length, 3);
  assert.equal(result[0].name, 'Acme · Support Engineer');
  assert.deepEqual(result[0].archives.map(({ id }) => id), ['current', 'earlier', 'legacy']);
  assert.ok(result.some(({ name }) => name === 'Library Assistant'));
  assert.deepEqual(filterResumePositions(result, 'private'), []);
});

test('search combines case-insensitive terms and sorts groups without changing them', () => {
  const groups = groupResumePositions([
    archive('one', { companyName: 'Acme', jobTitle: 'Platform Engineer', filename: 'resume-acme-infrastructure.pdf' }),
    archive('two', {
      companyName: 'Acme', jobTitle: 'Research Engineer', updatedAt: '2026-11-19T12:00:00Z',
    }),
    archive('three', {
      companyName: 'Brass Library', jobTitle: 'Archivist', updatedAt: '2026-11-25T12:00:00Z',
    }),
    archive('unknown', { kind: 'legacy', filename: 'resume-bay-coordinator.pdf', updatedAt: '' }),
  ]);
  const ids = (positions) => positions.map(({ archives }) => archives[0].id);
  assert.deepEqual(ids(filterResumePositions(groups, ' engineer  ACME ')), ['one', 'two']);
  assert.deepEqual(ids(filterResumePositions(groups, 'INFRASTRUCTURE acme')), ['one']);
  assert.deepEqual(ids(filterResumePositions(groups, 'acme archivist')), []);
  assert.deepEqual(ids(filterResumePositions(groups)), ['three', 'one', 'two', 'unknown']);
  assert.deepEqual(ids(filterResumePositions(groups, '', 'oldest')), ['two', 'one', 'three', 'unknown']);
  assert.deepEqual(ids(filterResumePositions(groups, '', 'name')), ['one', 'two', 'unknown', 'three']);
  assert.deepEqual(ids(filterResumePositions(groups, '', 'name-desc')), ['three', 'unknown', 'two', 'one']);
  assert.deepEqual(ids(groups), ['three', 'one', 'two', 'unknown']);
});
