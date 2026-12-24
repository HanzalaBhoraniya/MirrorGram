import assert from 'node:assert/strict';
import test from 'node:test';
import { runDoctorChecks } from '../src/commands/doctor.ts';
import { suggestCommandName } from '../src/cli.ts';
import { stripAnsiText } from '../src/core/progress.ts';

test('runDoctorChecks returns structured offline-safe checks with actionable fix hints and no ANSI', async () => {
  const report = await runDoctorChecks({
    online: false,
    globalOpts: { json: true, color: false, noAnim: true },
    env: { TERM: 'xterm-256color', NO_COLOR: '1' },
  });

  assert.equal(typeof report.ok, 'boolean');
  assert.ok(Array.isArray(report.checks));
  assert.ok(report.checks.length >= 6);

  const ids = new Set(report.checks.map((c) => c.id));
  assert.ok(ids.has('runtime'));
  assert.ok(ids.has('database'));
  assert.ok(ids.has('telegram'));
  assert.ok(ids.has('gemini'));
  assert.ok(ids.has('terminal'));
  assert.ok(ids.has('disk'));
  assert.ok(!ids.has('online_github'));

  for (const item of report.checks) {
    assert.equal(item.detail, stripAnsiText(item.detail));
    if (item.fix) {
      assert.equal(item.fix, stripAnsiText(item.fix));
    }
  }

  const serialized = JSON.stringify(report);
  assert.equal(serialized, stripAnsiText(serialized));
  assert.equal(
    report.summary.ok + report.summary.warn + report.summary.fail,
    report.checks.length
  );
});

test('suggestCommandName recovers common CLI typos', () => {
  assert.equal(suggestCommandName('downlod'), 'download');
  assert.equal(suggestCommandName('bckup'), 'backup');
  assert.equal(suggestCommandName('doctr'), 'doctor');
  assert.equal(suggestCommandName('chanel'), 'channel');
  assert.equal(suggestCommandName('completelyunrelatedcommandname'), null);
});
