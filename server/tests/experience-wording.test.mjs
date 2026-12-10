import assert from 'node:assert/strict';
import test from 'node:test';
import { experienceResumeWording, formatExperienceWording } from '../../extension/shared/experience-wording.js';

test('format saved notes locally without changing who did the work or attributing an extra result', () => {
  const role = { organization: 'Example Cafe', sampleText: 'Reconciled register totals.' };
  const note = 'at Example Cafe I used excel to track 12 orders. add this to my resume';
  assert.equal(formatExperienceWording(note, role), 'Tracked 12 orders using Excel.');
  assert.equal(experienceResumeWording({ text: note, wordingMode: 'exact' }, role), note);
  assert.equal(formatExperienceWording('I helped train two cashiers. add this to my resume', role), 'Helped train two cashiers.');
  assert.equal(formatExperienceWording('At Other Cafe, I handled orders.', role), '');
  assert.equal(formatExperienceWording('We might track orders next year.', role), '');
  assert.equal(formatExperienceWording('我负责整理库存。', role), '');
  assert.equal(formatExperienceWording('btw kinda helped debug the import job. add this to my resume', role), '');
  assert.equal(formatExperienceWording('At peak demand, coordinated deliveries.', role), 'At peak demand, coordinated deliveries.');
  assert.equal(formatExperienceWording('i used python to build dashboards and authored docs.', role), 'Used Python to build dashboards and authored docs.');
  assert.equal(formatExperienceWording('Measured disk I/O latency.', role), 'Measured disk I/O latency.');
  assert.equal(experienceResumeWording({
    text: note, wordingMode: 'polish', formattedText: 'Tracked 12 daily orders in Excel.',
  }, role), 'Tracked 12 daily orders in Excel.');
  assert.equal(experienceResumeWording({
    text: note, wordingMode: 'exact', formattedText: 'Tracked 12 daily orders in Excel.',
  }, role), note);
});
