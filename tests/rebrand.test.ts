import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_REBRAND_RULES,
  applyRebrandCaption,
  hasRebrandChanges,
  splitTelegramText,
} from '../server/rebrand.ts';
import type { RebrandRules } from '../src/types.ts';

function rules(overrides: Partial<RebrandRules> = {}): RebrandRules {
  return {
    ...DEFAULT_REBRAND_RULES,
    username_replacements: {},
    link_replacements: {},
    custom_footer: '',
    ...overrides,
  };
}

test('disabled rebranding preserves mentions, links, and long text exactly', () => {
  const raw = 'Hello @somebody — mirror: https://t.me/somewhere\n' + 'x'.repeat(3000);
  const r = rules({ enabled: false, strip_all_unlisted_links: true });
  assert.equal(applyRebrandCaption(raw, r, false, 4096), raw);
  assert.equal(hasRebrandChanges(raw, r, false), false);
});

test('replacements run before link stripping when rebranding is enabled', () => {
  const r = rules({
    enabled: true,
    username_replacements: { '@old_handle': '@new_handle' },
    link_replacements: { 'https://t.me/old': 'https://t.me/new' },
    strip_all_unlisted_links: true,
    clean_orphan_labels: false,
  });
  const output = applyRebrandCaption(
    '@old_handle https://t.me/old https://t.me/unlisted @keep',
    r,
    false,
    4096
  );
  assert.match(output, /@new_handle/);
  assert.match(output, /https:\/\/t\.me\/new/);
  assert.match(output, /@keep/);
  assert.doesNotMatch(output, /t\.me\/unlisted/);
});

test('text-only posts use the 4096-character limit instead of the caption limit', () => {
  const raw = 'a'.repeat(4000);
  const output = applyRebrandCaption(raw, rules({ enabled: true }), false, 4096);
  assert.equal(output.length, 4000);
});

test('media captions can still be capped at 1024 characters', () => {
  const raw = 'a'.repeat(1500);
  const output = applyRebrandCaption(raw, rules({ enabled: true }), false, 1024);
  assert.ok(output.length <= 1024);
  assert.ok(output.endsWith('...'));
});

test('long text is split without losing content', () => {
  const raw = 'word '.repeat(2200);
  const chunks = splitTelegramText(raw, 4096);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 4096));
  assert.equal(chunks.join(''), raw);
});

test('text-only rebranding keeps >4096 characters and splits instead of truncating', () => {
  const raw = 'a'.repeat(5000);
  const r = rules({ enabled: true, custom_footer: 'Footer' });
  const output = applyRebrandCaption(raw, r, false, 100_000);
  assert.equal(output, `${raw}\n\nFooter`);
  const chunks = splitTelegramText(output, 4096);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 4096));
  assert.equal(chunks.join(''), output);
});

test('short text remains a single message', () => {
  assert.deepEqual(splitTelegramText('hello world', 4096), ['hello world']);
  assert.deepEqual(splitTelegramText('', 4096), []);
});
