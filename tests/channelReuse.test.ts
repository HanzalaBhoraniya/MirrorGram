import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseLinkedChannel } from '../server/channelReuse.ts';

const channel = (channel_id: number, title: string) => ({ channel_id, title });

test('no explicit links means create a new channel', () => {
  assert.deepEqual(chooseLinkedChannel([], 'Backup list'), { kind: 'none' });
});

test('exactly one explicitly linked title match is reusable', () => {
  const linked = [channel(1, 'Backup'), channel(2, 'Other')];
  const choice = chooseLinkedChannel(linked, 'Backup', false);
  assert.equal(choice.kind, 'reuse');
  if (choice.kind === 'reuse') assert.equal(choice.channel.channel_id, 1);
});

test('duplicate linked titles are ambiguous, never guessed', () => {
  const linked = [channel(1, 'Backup'), channel(2, 'Backup')];
  assert.equal(chooseLinkedChannel(linked, 'Backup').kind, 'ambiguous');
});

test('backup flow does not reuse a differently named linked channel', () => {
  assert.deepEqual(chooseLinkedChannel([channel(1, 'Old title')], 'New title', false), {
    kind: 'none',
  });
});

test('a single renamed list link can be reused explicitly', () => {
  const choice = chooseLinkedChannel([channel(1, 'Old title')], 'New title', true);
  assert.equal(choice.kind, 'reuse');
});

test('multiple renamed list links require disambiguation', () => {
  const linked = [channel(1, 'One'), channel(2, 'Two')];
  assert.equal(chooseLinkedChannel(linked, 'New title', true).kind, 'ambiguous');
});
