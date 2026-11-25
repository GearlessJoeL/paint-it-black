import assert from 'node:assert/strict';
import test from 'node:test';
import { equivalentEditClaim, equivalentRoutineEditClaim, evaluateVerifiedEdit, prepareVerifiedEdit, validateEditEvidence } from '../structured-edit-evidence.mjs';

function source(id, text, kind = 'resume', roleId) {
  return { id, text, kind, roleId };
}

function check(text, sources, facts, options = {}) {
  return validateEditEvidence({ text, sources, facts, ...options });
}

function evaluate(text, sources, facts, options = {}) {
  return evaluateVerifiedEdit({ text, sources, facts, ...options });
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
  ]) assert.equal(evaluate(unsupported, [statement], [fact(statement, unsupported, wording)]).status, 'rejected');
  assert.equal(evaluate(claim.replace('research assistant', 'senior researcher'), [statement],
    [fact(statement, claim.replace('research assistant', 'senior researcher'), wording)]).status, 'needs_confirm');
  assert.equal(evaluate(claim.replace('and OCR', 'OCR, and SQL'), [statement],
    [fact(statement, claim.replace('and OCR', 'OCR, and SQL'), wording)]).status, 'needs_confirm');

  const bound = source('bounded', 'I used OCR for more than two years.', 'user');
  assert.equal(check('Used OCR for over 2 years.', [bound], [fact(bound, 'Used OCR for over 2 years.')]), null);
  assert.equal(evaluate('Used OCR for 2 years.', [bound], [fact(bound, 'Used OCR for 2 years.')]).status, 'rejected');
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

test('one-page shortening keeps qualifiers, quantities, and distinct actions', () => {
  const original = 'Used Terraform in order to initialize Kubernetes resources.';
  assert.ok(equivalentEditClaim(original, 'Initialized Kubernetes resources with Terraform.'));
  assert.ok(!equivalentEditClaim(original, 'Initialized 10 Kubernetes resources with Terraform.'));
  assert.ok(!equivalentEditClaim(original, 'Used Terraform primarily to initialize Kubernetes resources.'));
  assert.ok(!equivalentEditClaim(original, 'Monitored Kubernetes resources with Terraform.'));
});

test('routine shortening keeps the object of linked actions', () => {
  const initial = 'Built an MCP to retrieve Confluence documents and analyze them alongside deployment data.';
  const concise = 'Built an MCP to retrieve Confluence documents and analyze them with deployment data.';
  const different = 'Built an MCP to retrieve Confluence documents and analyze deployment data.';
  assert.equal(equivalentRoutineEditClaim(initial, concise), true);
  assert.equal(equivalentRoutineEditClaim(initial, different), false);
  assert.equal(equivalentRoutineEditClaim(different, initial), false);
});

test('preserves scope qualifiers while allowing concise ordinary rewrites', () => {
  const original = source('checks', 'Built an OCR pipeline with version/permission checks for municipal forms.');
  const shortened = 'Built an OCR pipeline for municipal forms.';
  assert.equal(check(shortened, [original], [fact(original, shortened)]), null);
  const qualified = source('scope', 'Built an OCR pipeline with validation checks for a prototype.');
  assert.equal(evaluate('Built an OCR pipeline.', [qualified], [fact(qualified, 'Built an OCR pipeline.')]).status, 'rejected');
  const timed = source('duration', 'Built an OCR pipeline with validation checks for 2 years.');
  const conciseTimed = 'Built an OCR pipeline for 2 years.';
  assert.equal(check(conciseTimed, [timed], [fact(timed, conciseTimed)]), null);
  const user = source('filler', 'At the lab, I also built OCR pipelines using CNNs for 2 years.', 'user', 'lab');
  const concise = 'Built OCR pipelines using CNNs for 2 years.';
  assert.equal(check(concise, [user], [fact(user, concise)], { targetRoleId: 'lab' }), null);
  assert.equal(evaluate(concise, [user], [fact(user, concise)], { targetRoleId: 'another' }).status, 'rejected');
});

test('supports reordered role and duration headings, hyphenated tenure, and precise tenure requests', () => {
  const samples = [
    ['I want to add ', 'my experience as research assistant working primarily on computer vision/CNN/OCR for 2 years', ' into Highlights.'],
    ['Add ', 'my 2-year research assistantship working on computer vision, CNN, and OCR', ' to Highlights.'],
    ['Include ', '2 years of research assistant experience working on computer vision, CNN, and OCR', ' in Highlights.'],
  ];
  const claim = 'Research Assistant (2 years): worked on computer vision, CNN, and OCR.';
  for (const [opening, quote, closing] of samples) {
    const user = source('tenure', opening + quote + closing, 'user');
    assert.equal(check(claim, [user], [fact(user, claim, quote)]), null, user.text);
    const longer = claim.replace('2 years', '2+ years');
    assert.ok(check(longer, [user], [fact(user, longer, quote)]), user.text);
    const otherRole = claim.replace('Research Assistant', 'Research Director');
    assert.ok(check(otherRole, [user], [fact(user, otherRole, quote)]), user.text);
  }
  const borrowed = source('posting', 'Include 2 years of research assistant experience required by the job in Highlights.', 'user');
  assert.ok(check(claim, [borrowed], [fact(borrowed, claim, '2 years of research assistant experience')]));
  const vague = source('vague', 'Include 2 years in Highlights.', 'user');
  assert.ok(check(claim, [vague], [fact(vague, claim, '2 years')]));
});

test('recognizes a present-tense labeled statement without accepting dependent cross-source wording', () => {
  const tooling = source('tooling', String.raw`\textbf{Agentic AI Tooling}: Builds tools for data teams.`);
  const research = source('research', 'I tested OCR for 2 years.', 'user');
  const first = 'Agentic AI Tooling: Builds tools for data teams';
  const second = 'Tested OCR for two years.';
  const facts = [fact(tooling, first), fact(research, second)];
  assert.equal(check(`${first}; ${second}`, [tooling, research], facts), null);
  assert.match(check(`${first}, ${second}`, [tooling, research], facts), /separate, complete/);
  const fragments = source('fragments', 'For two years.', 'experience');
  assert.ok(check(`${first}; For two years.`, [tooling, fragments], [fact(tooling, first), fact(fragments, 'For two years.')]));
});

test('combines an existing role bullet and an explicitly volunteered tool fact as independent statements', () => {
  const original = source('role-bullet', 'Deployed an internal reporting service.', 'resume', 'operations');
  const usage = 'I use Pulumi to initialize different resources';
  const user = source('earlier-turn', `At Fictional Studio, ${usage}, add this fact into the resume.`, 'user', 'operations');
  const options = { targetRoleId: 'operations', operation: 'rewrite_bullet' };
  for (const wording of ['Used Pulumi to initialize resources', 'Initialized resources using Pulumi',
    'Initialized various resources with Pulumi']) {
    const text = `${original.text} ${wording}.`;
    assert.equal(check(text, [original, user], [fact(original, original.text), fact(user, wording, usage)], options), null);
    assert.equal(evaluate(text, [original, user], [fact(original, original.text), fact(user, wording, usage)],
      { ...options, targetRoleId: 'other-role' }).status, 'rejected');
  }
  assert.equal(evaluate('Initialized 10 resources using Pulumi', [original, user],
    [fact(user, 'Initialized 10 resources using Pulumi', usage)], options).status, 'rejected');
  for (const flagged of ['Initialized production resources using Pulumi', 'Initialized PostgreSQL databases using Pulumi',
    'Initialized resources using Terraform', 'Deployed an internal reporting service using Pulumi']) {
    assert.equal(evaluate(flagged, [original, user], [fact(user, flagged, usage)], options).status, 'needs_confirm', flagged);
  }
  const qualified = source('lab', 'I use Python to analyze logs in a test environment.', 'user');
  const faithful = 'Analyzed logs in a test environment using Python.';
  assert.equal(check(faithful, [qualified], [fact(qualified, faithful)]), null);
  assert.equal(evaluate('Analyzed logs using Python.', [qualified], [fact(qualified, 'Analyzed logs using Python.')]).status, 'rejected');
});

test('recognizes equivalent technology spellings while flagging unseen swaps or fabricated quantities', () => {
  const quote = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB';
  const evidence = source('tool-use', `At a fictional lab, ${quote}. Add this to the resume.`, 'user', 'lab');
  const options = { operation: 'append_bullet', targetRoleId: 'lab' };
  const claim = 'Initialized new Kubernetes resources (pods and sidecars) and Amazon DynamoDB using Terraform.';
  assert.equal(check(claim, [evidence], [fact(evidence, claim, quote)], options), null);
  const equivalent = 'Used Terraform to initialize new Kubernetes resources (pods and sidecars) and AWS DynamoDB.';
  assert.equal(check(equivalent, [evidence], [fact(evidence, equivalent, quote)], options), null);
  assert.equal(evaluate(claim, [evidence], [fact(evidence, claim, quote.replace('terrafrom', 'Terraform'))], options).status, 'rejected');
  assert.equal(evaluate(claim.replace('new Kubernetes', '10 production Kubernetes'), [evidence],
    [fact(evidence, claim.replace('new Kubernetes', '10 production Kubernetes'), quote)], options).status, 'rejected');
  for (const flagged of [claim.replace('Kubernetes', 'Amazon EKS'), claim.replace('Terraform', 'OpenTofu')]) {
    assert.equal(evaluate(flagged, [evidence], [fact(evidence, flagged, quote)], options).status, 'needs_confirm', flagged);
  }
  for (const [label, literal] of [['Terraform', 'terrafrom'], ['Kubernetes', 'k8s'], ['AWS DynamoDB', 'dynamoDB']]) {
    assert.equal(check(label, [evidence], [fact(evidence, label, literal)], { operation: 'add_skills' }), null);
  }
  const related = source('related', 'I used k8s.io.', 'user');
  assert.equal(evaluate('Kubernetes', [related], [fact(related, 'Kubernetes', 'k8s.io')], { operation: 'add_skills' }).status, 'rejected');
  const chinese = source('chinese', '我使用K8s维护服务。', 'user');
  assert.equal(check('Kubernetes', [chinese], [fact(chinese, 'Kubernetes', 'K8s')], { operation: 'add_skills' }), null);
});

test('accepts subjectless casual statements and technical phrasing while rejecting negated/third-party contexts', () => {
  const use = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB.';
  const monitoring = 'monitored image ACR tier provisioning.';
  const evidence = source('infra', `At Juniper Lab, ${use} ${monitoring} Add this to the resume.`, 'user', 'infra');
  const one = 'Initialized new Kubernetes resources (pods and sidecars) and DynamoDB using Terraform.';
  const two = 'Monitored image ACR tier provisioning.';
  const text = `${one} ${two}`;
  const options = { operation: 'rewrite_bullet', targetRoleId: 'infra' };
  assert.equal(check(text, [evidence], [fact(evidence, one, use), fact(evidence, two, monitoring)], options), null);
  assert.equal(check(text, [evidence], [fact(evidence, text, `${use} ${monitoring}`)], options), null);
  assert.equal(evaluate(two, [evidence], [fact(evidence, two, `${use} ${monitoring}`)], options).status, 'needs_confirm');
  assert.equal(evaluate(two, [evidence], [fact(evidence, two, monitoring)], { ...options, targetRoleId: 'other' }).status, 'rejected');

  // Standalone subjectless casual note & normal technical phrases containing "no"/"without"/"if" are accepted.
  const casual = source('casual', 'Built an auto-scaler without manual intervention, zero downtime if pods fail.', 'user', 'infra');
  const casualClaim = 'Built an auto-scaler with zero downtime and no manual intervention when pods fail.';
  assert.equal(check(casualClaim, [casual], [fact(casual, casualClaim)], options), null);
});

test('does not inherit a candidate subject across questions, negation, fabrication, or third-party attribution', () => {
  const monitoring = 'monitored image ACR tier provisioning.';
  const claim = 'Monitored image ACR tier provisioning.';
  for (const context of [
    'I used Terraform? ', 'I might have used Terraform and ', 'I never used Terraform and ',
    'I used Terraform. My teammate ', 'I used Terraform. At another employer, ',
    'I used Terraform. I read the job posting for ', 'I used Terraform. I might have ', 'I used Terraform. I did not ',
  ]) {
    const evidence = source('candidate', context + monitoring, 'user');
    assert.equal(evaluate(claim, [evidence], [fact(evidence, claim, context + monitoring)]).status, 'rejected', context);
  }
  // Standalone subjectless bullet in a user message is now accepted tolerantly.
  const standalone = source('standalone', monitoring, 'user');
  assert.equal(check(claim, [standalone], [fact(standalone, claim, monitoring)]), null);
  const passive = source('passive', 'I deployed services. Monitored by an outside vendor.', 'user');
  assert.equal(evaluate('Monitored by an outside vendor.', [passive],
    [fact(passive, 'Monitored by an outside vendor.', 'Monitored by an outside vendor.')]).status, 'rejected');
});

test('prevents recombining distinct evidence or borrowing somebody else’s skills', () => {
  const vision = source('research', 'Tested CNN models.', 'resume', 'research');
  const workflows = source('ops', 'Maintained import workflows for 2 years.', 'resume', 'ops');
  const recombined = 'Tested CNN models for 2 years.';
  assert.equal(evaluate(recombined, [vision, workflows], [fact(vision, recombined)]).status, 'rejected');
  const compound = source('compound', 'Tested CNN models and maintained import workflows for 2 years.');
  assert.equal(evaluate(recombined, [compound], [fact(compound, recombined)]).status, 'needs_confirm');
  const mentor = source('mentor', 'My mentor used Docker in production.');
  assert.equal(evaluate('Used Docker in production.', [mentor], [fact(mentor, 'Used Docker in production.', 'used Docker in production')]).status, 'rejected');
  const project = source('project', 'I developed tests for OCR.', 'user', 'research');
  const updated = 'Built tests for OCR.';
  assert.equal(check(updated, [project], [fact(project, updated)], { targetRoleId: 'research' }), null);
  assert.match(check(updated, [project], [fact(project, updated)], { targetRoleId: 'ops' }), /different or unspecified role/);
  const unbound = { ...project, roleId: undefined };
  assert.equal(evaluate(updated, [unbound], [fact(project, updated)], { targetRoleId: 'research' }).status, 'rejected');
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

test('separates verified action statements without synthesizing their relationship', () => {
  const original = source('resume', 'Onboarded two engineers.', 'resume', 'ops');
  const usage = source('user', 'I used Pulumi to initialize cloud resources.', 'user', 'ops');
  const detail = source('incident', 'I investigated availability incidents.', 'user', 'ops');
  const sources = [original, usage, detail];
  const first = 'Onboarded two engineers,';
  const second = 'and initialized cloud resources using Pulumi';
  const third = 'investigated availability incidents';
  const input = {
    operation: 'rewrite_bullet', targetRoleId: 'ops', sources,
    text: `${first} ${second}, ${third}.`,
    facts: [fact(detail, third), fact(original, first), fact(usage, second)],
  };
  assert.match(validateEditEvidence(input), /separate, complete/);
  const result = prepareVerifiedEdit(input);
  assert.equal(result.reason, null);
  assert.equal(result.text, 'Onboarded two engineers. Initialized cloud resources using Pulumi. Investigated availability incidents.');
  assert.deepEqual(result.facts, [
    fact(detail, 'Investigated availability incidents'), fact(original, 'Onboarded two engineers'),
    fact(usage, 'Initialized cloud resources using Pulumi'),
  ]);

  for (const unverified of [
    { ...input, text: 'Onboarded two engineers with Pulumi.', facts: [fact(original, 'Onboarded two engineers'), fact(usage, 'with Pulumi', 'Pulumi')] },
    { ...input, text: 'Onboarded two engineers while initializing cloud resources using Pulumi.',
      facts: [fact(original, 'Onboarded two engineers'), fact(usage, 'initializing cloud resources using Pulumi')] },
    { ...input, targetRoleId: 'somewhere-else' },
    { ...input, text: input.text.replace('two engineers', 'ten engineers') },
  ]) assert.ok(prepareVerifiedEdit(unverified).reason);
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

test('explicit positive skill lists authorize only the exact named skills', () => {
  const opts = { operation: 'add_skills' };
  for (const text of [
    'Add CNN and OCR to my Technical Skills.',
    'My technical skills include CNN and OCR.',
    'Add my experience with CNN and OCR into my Technical Skills.',
  ]) {
    const statement = source('test', text, 'user');
    const facts = [fact(statement, 'CNN', 'CNN'), fact(statement, 'OCR', 'OCR')];
    assert.equal(check('CNN, OCR', [statement], facts, opts), null, text);
    assert.ok(check('CNN, OCR', [statement], facts), text);
    assert.ok(check('CNN, Expert OCR', [statement], [facts[0], fact(statement, 'Expert OCR', 'OCR')], opts));
    assert.ok(check('Used CNN', [statement], [fact(statement, 'Used CNN', 'CNN')], opts));
  }
  for (const text of [
    'Add OCR to Technical Skills.',
    "I don't know OCR. Add OCR to my Technical Skills.",
    'Add required skills from the job description to my Technical Skills.',
    'After I learn OCR, add OCR to my Technical Skills.',
    'Add 2 years of OCR to my Technical Skills.',
    'Add OCR 2026 to my Technical Skills.',
    'Add OCR to my Technical Skills if the job wants it.',
  ]) {
    const statement = source('test', text, 'user');
    const label = text.includes('OCR') ? 'OCR' : 'required skills';
    assert.ok(check(label, [statement], [fact(statement, label, label)], opts), text);
  }
  const wrongSource = source('posting', 'Add OCR to my Technical Skills.', 'posting');
  assert.ok(check('OCR', [wrongSource], [fact(wrongSource, 'OCR', 'OCR')], opts));
});

test('uses a prior affirmative fact when a follow-up cites only the categorized skill instruction', () => {
  const prior = source('earlier-turn', 'At Fictional Studio, I use pulumi to initialize resources.', 'user', 'operations');
  const instruction = 'add Pulumi to Infrastructure & DevOps skills';
  const current = source('follow-up', `Add Pulumi to my second work bullet and ${instruction}.`, 'user');
  const opts = { operation: 'add_skills' };
  assert.equal(check('Pulumi', [prior], [fact(prior, 'Pulumi', 'pulumi')], opts), null);
  assert.equal(check('Pulumi', [prior, current], [fact(current, 'Pulumi', instruction)], opts), null);
  assert.ok(check('Pulumi', [current], [fact(current, 'Pulumi', instruction)], opts));
  for (const statement of ['I want to use Pulumi.', 'I never used Pulumi.', 'My mentor used Pulumi.',
    'I used PulumiHelper.', 'I used Python to inspect examples from Pulumi documentation.']) {
    const unsupported = { ...prior, text: statement };
    assert.ok(check('Pulumi', [unsupported, current], [fact(current, 'Pulumi', instruction)], opts), statement);
  }
  const negated = { ...current, text: `I do not know Pulumi. Please ${instruction}.` };
  assert.ok(check('Pulumi', [prior, negated], [fact(negated, 'Pulumi', instruction)], opts));
  assert.ok(check('Expert Pulumi', [prior, current], [fact(current, 'Expert Pulumi', instruction)], opts));
  const mistaken = source('earlier-typo', 'I used terrafrom to initialize resources.', 'user');
  const edit = source('next-turn', 'Add Terraform to Infrastructure & DevOps skills.', 'user');
  assert.equal(check('Terraform', [mistaken, edit], [fact(edit, 'Terraform', edit.text)], opts), null);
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

test('routes cross-language translations to needs_confirm rather than auto-applying or rejecting', () => {
  const prior = source('prior', 'I used CNN and OCR for 2 years.', 'user');
  const current = source('current', '把我前面说的经历加到亮点。', 'user');
  const claim = 'Used CNN and OCR for 2 years.';
  assert.equal(check(claim, [prior, current], [fact(prior, claim)]), null);
  assert.equal(evaluate(claim, [prior, current], [fact(current, claim)]).status, 'rejected');
  assert.equal(evaluate('使用 CNN 和 OCR 2 年。', [prior, current], [fact(prior, '使用 CNN 和 OCR 2 年。')]).status, 'needs_confirm');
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

test('prevents responsibility escalation, quantity-object swaps, and dropped-fact compression', () => {
  const enAssist = source('assist-en', 'Assisted engineers managing Kubernetes deployments.', 'user', 'infra');
  const enEscalated = 'Managed Kubernetes deployments.';
  assert.equal(evaluate(enEscalated, [enAssist], [fact(enAssist, enEscalated)], { targetRoleId: 'infra' }).status, 'needs_confirm');

  const zhAssist = source('assist-zh', '协助负责 Kubernetes 部署的工程师。', 'user', 'infra');
  const zhEscalated = '负责 Kubernetes 部署。';
  assert.equal(evaluate(zhEscalated, [zhAssist], [fact(zhAssist, zhEscalated)], { targetRoleId: 'infra' }).status, 'needs_confirm');

  const counts = source('counts', 'Managed 2 clusters and 5 tables.', 'user', 'infra');
  assert.equal(evaluate('Managed 2 clusters and 5 tables.', [counts], [fact(counts, 'Managed 2 clusters and 5 tables.')], { targetRoleId: 'infra' }).status, 'approved');
  assert.equal(evaluate('Managed 5 clusters and 2 tables.', [counts], [fact(counts, 'Managed 5 clusters and 2 tables.')], { targetRoleId: 'infra' }).status, 'rejected');

  const zhCounts = source('zh-counts', '管理 2 个集群和 5 张表。', 'user', 'infra');
  assert.equal(evaluate('管理 5 个集群和 2 张表。', [zhCounts], [fact(zhCounts, '管理 5 个集群和 2 张表。')], { targetRoleId: 'infra' }).status, 'rejected');

  assert.equal(equivalentEditClaim('Maintained Terraform deployments and participated in on-call rotation.', 'Maintained Terraform deployments.'), false);
  assert.equal(equivalentEditClaim('维护 Terraform 部署并参与值班。', '维护 Terraform 部署。'), false);
});

test('verifies transition direction, derived metric direction/duties, metric anchors, natural counts, and skill exposure', () => {
  // Reversed numeric or entity transitions are rejected in both edit and compression.
  const latency = source('latency', 'Reduced latency from 900 ms to 300 ms.', 'user', 'infra');
  assert.equal(evaluate('Reduced latency from 300 ms to 900 ms.', [latency], [fact(latency, 'Reduced latency from 300 ms to 900 ms.')], { targetRoleId: 'infra' }).status, 'rejected');
  const migration = source('mig', 'Migrated database from MySQL to PostgreSQL.', 'user', 'infra');
  assert.equal(evaluate('Migrated database from PostgreSQL to MySQL.', [migration], [fact(migration, 'Migrated database from PostgreSQL to MySQL.')], { targetRoleId: 'infra' }).status, 'rejected');
  assert.equal(equivalentEditClaim('Migrated database from MySQL to PostgreSQL.', 'Migrated database from PostgreSQL to MySQL.'), false);

  // Derived metric checks both direction and extra ungrounded duties.
  const drop = source('drop', 'Reduced latency from 100 seconds to 50 seconds.', 'user', 'infra');
  const metric = { operation: 'percent_decrease', sourceId: drop.id, quote: 'from 100 seconds to 50 seconds', from: 100, to: 50, unit: 'seconds' };
  assert.equal(evaluate('Reduced latency by 50%.', [drop], [fact(drop, 'Reduced latency by 50%.')], { targetRoleId: 'infra', derivedMetric: metric }).status, 'approved');
  assert.equal(evaluate('Led incident response and increased latency by 50%.', [drop],
    [fact(drop, 'Led incident response and increased latency by 50%.')], { targetRoleId: 'infra', derivedMetric: metric }).status, 'rejected');
  assert.equal(evaluate('Led incident response and reduced latency by 50%.', [drop],
    [fact(drop, 'Led incident response and reduced latency by 50%.')], { targetRoleId: 'infra', derivedMetric: metric }).status, 'needs_confirm');

  // Swapped metric percentages between latency and memory are rejected.
  const twoMetrics = source('two-metrics', 'Reduced latency by 30% and cut memory by 50%.', 'user', 'infra');
  assert.equal(evaluate('Reduced latency by 50% and cut memory by 30%.', [twoMetrics],
    [fact(twoMetrics, 'Reduced latency by 50% and cut memory by 30%.')], { targetRoleId: 'infra' }).status, 'rejected');
  assert.equal(equivalentEditClaim('Reduced latency by 30% and cut memory by 50%.', 'Reduced latency by 50% and cut memory by 30%.'), false);

  // Irregular plurals ("two people" -> "2 people") auto-apply; accurate ZH->EN count translations route to needs_confirm.
  const people = source('people', 'Coordinated shifts for two people.', 'user', 'ops');
  assert.equal(evaluate('Coordinated shifts for 2 people.', [people], [fact(people, 'Coordinated shifts for 2 people.')], { targetRoleId: 'ops' }).status, 'approved');
  const zhCounts = source('zh-counts-tr', '我管理了 2 个集群和 5 张表。', 'user', 'infra');
  assert.equal(evaluate('Managed 2 clusters and 5 tables.', [zhCounts], [fact(zhCounts, 'Managed 2 clusters and 5 tables.')], { targetRoleId: 'infra' }).status, 'needs_confirm');

  // Questions or passive video mentions do not authorize adding a skill.
  const addRust = source('add-rust', 'Add Rust to Infrastructure skills.', 'user');
  for (const nonUse of ['Do you know Rust?', '我看过 Rust 视频。']) {
    const prior = source('prior', nonUse, 'user');
    assert.equal(evaluate('Rust', [prior, addRust], [fact(addRust, 'Rust', addRust.text)], { operation: 'add_skills' }).status, 'rejected', nonUse);
  }
});
