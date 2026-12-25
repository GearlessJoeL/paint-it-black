import assert from 'node:assert/strict';
import test from 'node:test';
import { findJobGaps } from '../job-gap-rules.mjs';

const bullet = (text, id = 'item') => ({ id, kind: 'bullet', label: 'Summary', text });
const section = (label, text) => ({ id: 'section', label, kind: 'section', text });
const compare = (jd, text) => findJobGaps(jd, [bullet(text)]);

test('a standalone section provides the server and queue, while the body supplies the tier', () => {
  const rule = '申请时韩服单双排达到最强王者，须提供可核验的账号。';
  const listed = '示例账号 钻石 II，25 LP，胜率 54%。';
  const [finding] = findJobGaps('任职要求\n1. ' + rule + '\n2. 至少两个赛季。', [
    section('韩服单／双排', listed + '数据见赛事网站。'),
    bullet('赛季冠军。'),
  ]);
  assert.equal(finding.id, 'section');
  assert.equal(finding.requirement, rule);
  assert.equal(finding.evidence, listed);
  assert.match(finding.reason, /钻石 II.*最强王者/);
  assert.equal(finding.suggestion, 'hide');
});

test('tier comparisons require the relevant ladder and a single, non-historical claim', () => {
  const jd = '申请时韩服单双排达到最强王者。';
  for (const target of [
    section('国服单双排', '钻石 II'), section('韩服灵活排位', '钻石 II'),
    section('韩服单双排', '最强王者'), section('韩服单双排', '历史最高钻石 II'),
    section('排位', '钻石 II'), section('韩服单双排', '另附账号'),
    section('韩服单双排', '钻石 II 至最强王者'), section('韩服单双排', '上赛季钻石 II'),
    section('韩服单双排', '指导钻石段位的队友'), section('韩服单双排', '国服钻石 II'),
    section('韩服单双排（历史最高）', '钻石 II'),
  ]) assert.deepEqual(findJobGaps(jd, [target]), [], JSON.stringify(target));

  assert.equal(compare('KR solo queue Challenger required.', 'KR solo queue Diamond III.')[0].suggestion, 'soften');
  assert.equal(compare('申请时韩服王者', '韩服宗师').length, 1);
  assert.equal(compare(jd, '韩服单双排 钻石 II (2026-12-25)').length, 1);
  assert.deepEqual(compare('KR solo queue Diamond required.', 'KR solo queue Master.'), []);
});

test('compare only explicit durations with the same subject, across common formats', () => {
  for (const [required, listed] of [
    ['5+ years of Python experience.', 'Developer with 2 years of experience in Python.'],
    ['Minimum five years of experience with Python', 'Python (2 years)'],
    ['5+ years of Python', '2 years of Python experience'],
    ['At least 4 years of C++ experience', 'C++: 1.5 years'],
    ['Required: 5 years of experience.', 'Two years of experience.'],
    ['Minimum 5 years of professional experience', '2 years of work experience'],
    ['At least 4 years of Java experience', 'Java: 2 years of experience.'],
    ['至少 3 年 Java 开发经验', '2 年 Java 开发经验'],
    ['需要三年以上工作经验', '两年工作经验'],
    ['至少 3 年 Python 经验', 'Python：2 年'],
  ]) {
    const [gap] = compare(required, listed);
    assert.equal(gap?.evidence, listed, required);
    assert.equal(gap.requirement, required);
    assert.equal(gap.suggestion, 'soften');
  }
});

test('avoid inferred experience, alternatives, approximations and unsupported comparisons', () => {
  const rule = 'At least 5 years of Java experience.';
  for (const listed of [
    'Java, Spring, and databases.', '2019–2022 Java developer.', '2 years of JavaScript experience.',
    '2 years of experience.', 'Java since 2023.', '6 years of Java experience.', '5 years of Java experience.',
    '2+ years of Java experience.', 'At least 2 years of Java experience.', '2–4 years of Java experience.',
    '2 years in support and 10 years of Java experience.', 'Mentored staff with 2 years of Java experience.',
    'Hired developers with 2 years of Java experience.',
    'Over 2 years of Java experience.', '2-year Java certificate.', 'No Java experience.',
  ]) assert.deepEqual(compare(rule, listed), [], listed);
  for (const jd of [
    '5 years of Java experience preferred.', 'At least 5 years of Java experience or equivalent.',
    '5 years of Java experience are not required.', 'No minimum of 5 years of Java experience.',
    'Up to 5 years of Java experience required.', 'Requirements: 3 to 5 years of Java experience.',
    '5+ years of Java experience is a plus.', '5+ years of Java experience or a degree.',
    'Requirements\nPreferred qualifications\n5 years of Java experience.',
    'Nice to have:\n5+ years of Java experience.', 'Our company has 5+ years of Java experience.',
    'Preferred:\n5+ years of Java experience.', 'Nice-to-have: 5+ years of Java experience.',
    '5+ years of Java experience. 3+ years of Java experience.',
  ]) assert.deepEqual(compare(jd, '2 years of Java experience.'), [], jd);
  assert.deepEqual(compare('至少五年经验', '十一年经验'), []);
  assert.deepEqual(compare('至少 5 年经验', '先后在不同项目担任开发 2 年。'), []);
  assert.deepEqual(compare('5+ years of experience.', '2 years of experience maintaining hardware.'), []);
});

test('language comparisons keep score systems, skills and languages separate', () => {
  assert.equal(findJobGaps('英语要求 C1', [section('英语', 'B1')])[0].evidence, 'B1');
  assert.equal(findJobGaps('IELTS 7 required', [section('雅思', '总分 6.5')])[0].evidence, '总分 6.5');
  for (const [rule, evidence] of [
    ['英语要求达到 C1', '英语 B2'], ['Minimum qualifications\nC1 English', 'English: B1'],
    ['German C1 or higher.', 'German (CEFR B2).'], ['雅思总分不低于7分', 'IELTS: 6.5'],
    ['Minimum TOEFL iBT score of 95.', 'TOEFL iBT 85.'], ['IELTS 7.0 or higher.', '雅思总分6分'],
  ]) assert.equal(compare(rule, evidence)[0]?.evidence, evidence, rule);
  for (const [rule, evidence] of [
    ['英语最低 C1', '法语 B2'], ['English C1 required.', 'English and French B2.'],
    ['English C1 required.', 'English: fluent.'], ['English C1 required.', 'English B2B sales.'],
    ['English C1 required.', 'Taught English at the B2 level.'],
    ['English C1 required.', 'English B2 course.'],
    ['English C1 required.', 'B2 visa, English speaker.'],
    ['English C1 required.', 'English: B2 to C1.'],
    ['Minimum IELTS 7.', 'TOEFL iBT 100.'], ['IELTS 7 or equivalent.', 'IELTS 6.0'],
    ['IELTS 7 or higher.', 'IELTS 6.5 speaking, 7.5 overall.'],
    ['IELTS 7 or higher.', 'IELTS 6.5, IELTS 8.0.'],
    ['IELTS 7 or higher.', 'IELTS 6.5+'], ['English C1 required.', 'English B2 or above.'],
    ['IELTS 7 required.', 'IELTS 6.55'], ['TOEFL minimum 100', 'TOEFL 85.5'],
    ['IELTS 7 or higher.', 'IELTS 7.5'], ['雅思不作要求，7分优先', '雅思6分'],
    ['最低要求\n托福100分或雅思7分', '雅思6分'], ['要求雅思7分', '预计雅思6分'],
  ]) assert.deepEqual(compare(rule, evidence), [], rule + ' | ' + evidence);
});

test('report at most one gap per target and suppress a requirement met elsewhere', () => {
  const jd = 'At least 5 years of Java experience. English C1 required. IELTS 7 required.';
  const targets = [bullet('2 years of Java experience. English B2.', 'a'), bullet('IELTS 6.5.', 'b')];
  assert.deepEqual(findJobGaps(jd, targets).map(g => g.id), ['a', 'b']);
  const met = [...targets, bullet('7+ years of Java experience.', 'c')];
  assert.equal(findJobGaps(jd, met).find(g => g.id === 'a')?.evidence, 'English B2.');
  assert.deepEqual(findJobGaps(jd, [...met, bullet('English C2. IELTS 8.', 'd')]), []);
});

test('education compares only explicit highest qualifications and GPAs on the same scale', () => {
  const jd = "A master's degree is required.";
  assert.equal(compare(jd, "Highest completed degree: bachelor's degree.").length, 1);
  assert.equal(findJobGaps('至少硕士学历', [section('最高学历', '本科')]).length, 1);
  assert.equal(compare('Minimum GPA of 3.5/4.0.', 'Cumulative GPA: 3.1/4.0.').length, 1);
  for (const [job, entry] of [
    [jd, "Bachelor's degree in Physics."], [jd, "Highest degree: master's degree in progress."],
    ["Master's degree or equivalent required.", "Highest qualification: bachelor's degree."],
    ['硕士及以上', '本科毕业'], ['硕士及以上', '最高学历为本科，硕士在读。'],
    ['Minimum GPA of 3.5/4.0.', 'GPA 3.1/5.0'], ['Minimum GPA of 3.5/4.0.', 'GPA: 3.1'],
    ['Minimum GPA of 3.5/4.0.', 'Major GPA 3.0/4.0.'], ['Minimum GPA 3.5', 'GPA: 2.8/4'],
  ]) assert.deepEqual(compare(job, entry), [], entry);
});
