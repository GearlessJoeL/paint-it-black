import assert from 'node:assert/strict';
import test from 'node:test';
import { validateEditEvidence } from '../structured-edit-evidence.mjs';

function source(id, text, kind = 'resume', roleId) {
  return { id, text, kind, roleId };
}

function check(text, sources, facts, options = {}) {
  return validateEditEvidence({ text, sources, facts, ...options });
}

function fact(source, claim, quote = source.text) {
  return { sourceId: source.id, quote, claim };
}

test('validates an exact volunteered source and keeps English duration, role and skills together', () => {
  const wording = 'my experience as research assistant working primarily on computer vision/CNN/OCR for 2 years';
  const statement = source('current', `I wanna add ${wording} into highlights to match the gap`, 'user');
  const claim = 'Worked as a research assistant on computer vision, CNNs, and OCR for two years.';
  assert.equal(check(claim, [statement], [fact(statement, claim, wording)]), null);
  for (const unsupported of [
    claim.replace('two years', '2+ years'),
    claim.replace('two years', 'three years'),
    claim.replace('research assistant', 'senior researcher'),
    claim.replace('and OCR', 'OCR, and SQL'),
  ]) assert.match(check(unsupported, [statement], [fact(statement, unsupported, wording)]), /scope|quantities/);

  const bound = source('bounded', 'I used OCR for more than two years.', 'user');
  assert.equal(check('Used OCR for over 2 years.', [bound], [fact(bound, 'Used OCR for over 2 years.')]), null);
  assert.ok(check('Used OCR for 2 years.', [bound], [fact(bound, 'Used OCR for 2 years.')]));
});

test('allows bounded ordinary rewrites and requires coverage for every added clause', () => {
  const tests = source('tests', 'Authored regression tests for Node.js.');
  const tooling = source('tooling', 'Developed a Rust CLI.', 'experience');
  const first = 'Wrote regression tests for Node.js';
  const second = 'built a Rust CLI';
  const combined = `${first}; ${second}.`;
  assert.equal(check(combined, [tests, tooling], [fact(tests, first), fact(tooling, second)]), null);
  assert.match(check(combined, [tests, tooling], [fact(tests, first)]), /supporting evidence/);
  assert.ok(check('Led a distributed inference team.', [tests], []));
  assert.ok(check(first, [tests], [fact(tests, first, 'Authored tests for Node.js.')]));
  assert.ok(check(first, [tests, tests], [fact(tests, first)]));
});

test('prevents recombining distinct evidence or borrowing somebody else’s skills', () => {
  const vision = source('research', 'Tested CNN models.', 'resume', 'research');
  const workflows = source('ops', 'Maintained import workflows for 2 years.', 'resume', 'ops');
  const recombined = 'Tested CNN models for 2 years.';
  assert.ok(check(recombined, [vision, workflows], [fact(vision, recombined)]));
  const compound = source('compound', 'Tested CNN models and maintained import workflows for 2 years.');
  assert.ok(check(recombined, [compound], [fact(compound, recombined)]));
  const mentor = source('mentor', 'My mentor used Docker in production.');
  assert.ok(check('Used Docker in production.', [mentor], [fact(mentor, 'Used Docker in production.', 'used Docker in production')]));
  const project = source('project', 'I developed tests for OCR.', 'user', 'research');
  const updated = 'Built tests for OCR.';
  assert.equal(check(updated, [project], [fact(project, updated)], { targetRoleId: 'research' }), null);
  assert.match(check(updated, [project], [fact(project, updated)], { targetRoleId: 'ops' }), /different or unspecified role/);
  const unbound = { ...project, roleId: undefined };
  assert.ok(check(updated, [unbound], [fact(project, updated)], { targetRoleId: 'research' }));
});

test('different sources cannot contribute dependent duration or qualifier fragments', () => {
  const skills = source('gis', 'Used GIS.', 'resume');
  const duration = source('duration', 'For two years.', 'experience');
  const first = 'Used GIS';
  const second = 'for two years';
  for (const separation of [' ', ', ', '; ', '. ']) {
    const text = first + separation + second + '.';
    assert.ok(check(text, [skills, duration], [fact(skills, first), fact(duration, second)]), text);
  }
  const responsibility = source('responsibility', 'Led research operations.', 'experience');
  const next = 'led research operations';
  assert.match(check(first + ' and ' + next + '.', [skills, responsibility], [fact(skills, first), fact(responsibility, next)]),
    /separate, complete/);
  assert.equal(check(first + '. ' + next + '.', [skills, responsibility], [fact(skills, first), fact(responsibility, next)]), null);
});

test('rejects directive-only, hypothetical, negated, and third-party sources', () => {
  const claim = 'Used Docker for 2 years.';
  for (const text of [
    'Add Docker for 2 years to Highlights.',
    'I never used Docker for 2 years.',
    'I might have used Docker for 2 years.',
    'Pretend I used Docker for 2 years.',
    'My mentor used Docker for 2 years.',
    'I wrote tests, and add Docker for 2 years.',
    'I want to include my future experience using Docker for 2 years.',
  ]) {
    const statement = source('test', text, 'user');
    const quote = text.includes('used Docker') ? 'used Docker for 2 years' : 'Docker for 2 years';
    assert.ok(check(claim, [statement], [fact(statement, claim, quote)]), text);
  }
  const statement = source('test', 'I did not use Kubernetes, but I used Docker for 2 years.', 'user');
  assert.equal(check(claim, [statement], [fact(statement, claim, 'I used Docker for 2 years.')]), null);
});

test('allows distinct skill labels from one affirmed fact and rejects unsupported names or skill levels', () => {
  const wording = 'my experience with CNN and OCR from my research assistant role';
  const statement = source('test', `Add ${wording} into Technical Skills.`, 'user');
  const opts = { operation: 'add_skills' };
  assert.equal(check('CNN, OCR', [statement], [fact(statement, 'CNN', 'CNN'), fact(statement, 'OCR', 'OCR')], opts), null);
  assert.ok(check('Expert OCR', [statement], [fact(statement, 'Expert OCR', 'OCR')], opts));
  assert.ok(check('CNN, SQL', [statement], [fact(statement, 'CNN', 'CNN'), fact(statement, 'SQL', 'OCR')], opts));
  const team = source('team', 'My mentor used Docker.');
  assert.ok(check('Docker', [team], [fact(team, 'Docker', 'Docker')], opts));
});

test('accepts affirmative Chinese facts and preserves literal quantities and bound', () => {
  const quote = '我使用了CNN和OCR两年';
  const statement = source('chinese', `${quote}，请把这段加到亮点。`, 'user');
  const claim = '使用CNN和OCR 2 年。';
  assert.equal(check(claim, [statement], [fact(statement, claim, quote)]), null);
  assert.equal(check('OCR', [statement], [fact(statement, 'OCR', 'OCR')], { operation: 'add_skills' }), null);
  for (const text of ['我没有使用CNN和OCR两年。', '我计划使用CNN和OCR两年。', '请添加使用CNN和OCR两年。']) {
    const unsafe = source('chinese', text, 'user');
    assert.ok(check(claim, [unsafe], [fact(unsafe, claim, '使用CNN和OCR两年')]), text);
  }
  const bound = source('bound', '我使用CNN和OCR超过十二年。', 'user');
  const confirmed = '使用CNN和OCR超过12年。';
  assert.equal(check(confirmed, [bound], [fact(bound, confirmed)]), null);
  assert.ok(check(claim, [bound], [fact(bound, claim)]));
});

test('allows cited candidate evidence in a different-language edit request without guessing a translation', () => {
  const prior = source('prior', 'I used CNN and OCR for 2 years.', 'user');
  const current = source('current', '把我前面说的经历加到亮点。', 'user');
  const claim = 'Used CNN and OCR for 2 years.';
  assert.equal(check(claim, [prior, current], [fact(prior, claim)]), null);
  assert.ok(check(claim, [prior, current], [fact(current, claim)]));
  assert.ok(check('使用 CNN 和 OCR 2 年。', [prior, current], [fact(prior, '使用 CNN 和 OCR 2 年。')]));
});

test('verifies derived percentages against one cited same-unit range and its direction', () => {
  const quote = 'I cut build time from 12 minutes to 8 minutes';
  const statement = source('user', `At Fictional Studio, ${quote}.`, 'user', 'role');
  const text = 'Reduced build time by about 33%.';
  const derivedMetric = {
    operation: 'percent_decrease', sourceId: statement.id, quote: 'from 12 minutes to 8 minutes',
    from: 12, to: 8, unit: 'minutes',
  };
  assert.equal(check(text, [statement], [fact(statement, text, quote)], { derivedMetric, targetRoleId: 'role' }), null);
  assert.ok(check(text, [statement], [fact(statement, text, quote)]));
  for (const invalid of [
    { ...derivedMetric, sourceId: 'another' }, { ...derivedMetric, from: 15 },
    { ...derivedMetric, operation: 'percent_increase' }, { ...derivedMetric, unit: 'hours' },
  ]) assert.ok(check(text, [statement], [fact(statement, text, quote)], { derivedMetric: invalid }));
  for (const wrong of ['Reduced build time by 33%.', 'Reduced build time by about 40%.', 'Reduced cost by about 33%.']) {
    assert.ok(check(wrong, [statement], [fact(statement, wrong, quote)], { derivedMetric }), wrong);
  }
  const mixed = source('mix', 'Reduced build time from 12 minutes to 8 seconds.');
  assert.ok(check(text, [mixed], [fact(mixed, text)], {
    derivedMetric: { ...derivedMetric, sourceId: mixed.id, quote: 'from 12 minutes to 8 seconds', unit: 'seconds' },
  }));
});
