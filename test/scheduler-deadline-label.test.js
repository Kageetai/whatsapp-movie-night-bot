const assert = require('node:assert/strict');
const test = require('node:test');
const { Scheduler } = require('../dist/services/scheduler.js');
for (const [timezone, instant, hour] of [
  ['Europe/Berlin', '2026-12-10T12:00:00Z', 16],
  ['Europe/Berlin', '2026-07-09T12:00:00Z', 16],
  ['America/New_York', '2026-07-09T12:00:00Z', 16],
]) {
  test(`deadline label uses ${timezone} at ${instant}`, () => {
    const scheduler = new Scheduler({ timezone, deadlineDay: 5, deadlineHour: hour });
    const expectedZone = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeZoneName: 'short' })
      .formatToParts(new Date(instant)).find(p => p.type === 'timeZoneName').value;
    const label = scheduler.getDeadlineString(new Date(instant));
    assert.match(label, /Friday/);
    assert.ok(label.includes('16:00'));
    assert.ok(label.endsWith(expectedZone));
  });
}
