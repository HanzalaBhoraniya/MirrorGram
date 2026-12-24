import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFileUri,
  copyClipboardOsc52,
  disableBracketedPaste,
  enableBracketedPaste,
  formatTerminalCapsSummary,
  getTerminalCaps,
  link,
  notifyDone,
  popKittyKeyboard,
  pushKittyKeyboard,
  resetTabTitle,
  setTabTitle,
  wrapSync,
} from '../src/core/terminal_caps.ts';

test('buildFileUri handles POSIX paths and Windows drive letters cleanly', () => {
  assert.equal(buildFileUri('/home/user/My Video.mp4'), 'file:///home/user/My%20Video.mp4');
  assert.equal(buildFileUri('D:\\Downloads\\Course Vault\\ep1.mp4'), 'file:///D:/Downloads/Course%20Vault/ep1.mp4');
  assert.equal(buildFileUri('c:\\temp\\out.pdf'), 'file:///C:/temp/out.pdf');
});

test('getTerminalCaps gates Kitty keyboard strictly to desktop terminals and off on Termux/unknown', () => {
  const kitty = getTerminalCaps(
    { isTTY: true },
    { env: { TERM_PROGRAM: 'kitty', TERM: 'xterm-kitty', COLORTERM: 'truecolor' }, isTTY: true, argv: [] }
  );
  assert.equal(kitty.kittyKeyboard, true);
  assert.equal(kitty.syncOutput, true);
  assert.equal(pushKittyKeyboard(kitty), '\x1b[>1u');
  assert.equal(popKittyKeyboard(kitty), '\x1b[<u');

  const termux = getTerminalCaps(
    { isTTY: true },
    { env: { TERMUX_VERSION: '0.118.0', TERM: 'xterm-256color', PREFIX: '/data/data/com.termux/files/usr' }, isTTY: true, argv: [] }
  );
  assert.equal(termux.kittyKeyboard, false);
  assert.equal(termux.osc94, false);
  assert.equal(termux.oscNotify, false);
  assert.equal(pushKittyKeyboard(termux), '');

  const unknown = getTerminalCaps(
    { isTTY: true },
    { env: { TERM: 'xterm-256color' }, isTTY: true, argv: [] }
  );
  assert.equal(unknown.kittyKeyboard, false);
});

test('notifyDone suppresses OSC 9/777 inside tmux/screen unless passthrough is enabled', () => {
  const tmuxCaps = getTerminalCaps(
    { isTTY: true },
    { env: { TMUX: '/tmp/tmux-1000/default', TERM_PROGRAM: 'WezTerm', TERM: 'tmux-256color' }, isTTY: true, argv: [] }
  );
  assert.equal(tmuxCaps.oscNotify, false);
  assert.equal(notifyDone('MirrorGram', 'Done', tmuxCaps, { TMUX: '1' }), '');

  const screenCaps = getTerminalCaps(
    { isTTY: true },
    { env: { STY: '1234.pts-0', TERM: 'screen-256color' }, isTTY: true, argv: [] }
  );
  assert.equal(screenCaps.oscNotify, false);

  const passthroughCaps = getTerminalCaps(
    { isTTY: true },
    { env: { TMUX: '1', TMUX_PASSTHROUGH: '1', WT_SESSION: 'abc' }, isTTY: true, argv: [] }
  );
  assert.equal(passthroughCaps.oscNotify, true);
  assert.match(notifyDone('MirrorGram', 'Saved 5 files', passthroughCaps, { WT_SESSION: 'abc' }), /^\x1b\]9;MirrorGram: Saved 5 files\x07$/);

  const kittyCaps = getTerminalCaps(
    { isTTY: true },
    { env: { TERM_PROGRAM: 'kitty', KITTY_WINDOW_ID: '1' }, isTTY: true, argv: [] }
  );
  assert.equal(notifyDone('MirrorGram', 'Saved 5 files', kittyCaps, { TERM_PROGRAM: 'kitty' }), '\x1b]777;notify;MirrorGram;Saved 5 files\x07');
});

test('Mode 2026, OSC 8, OSC 2, OSC 52, bracketed paste strip cleanly when non-TTY or --no-anim/--no-color', () => {
  const wtCaps = getTerminalCaps(
    { isTTY: true },
    { env: { WT_SESSION: '123', COLORTERM: 'truecolor', COLORFGBG: '0;15' }, isTTY: true, argv: [] }
  );
  assert.equal(wtCaps.isLightBg, true);
  assert.equal(wrapSync('hello', wtCaps), '\x1b[?2026hhello\x1b[?2026l');
  assert.equal(link('Release', 'https://github.com/HanzalaBhoraniya/MirrorGram', wtCaps), '\x1b]8;;https://github.com/HanzalaBhoraniya/MirrorGram\x07Release\x1b]8;;\x07');
  assert.equal(setTabTitle('MirrorGram 42%', wtCaps), '\x1b]2;MirrorGram 42%\x07');
  assert.equal(resetTabTitle(wtCaps), '\x1b]2;\x07');
  assert.equal(copyClipboardOsc52('mirrorgram doctor', wtCaps), `\x1b]52;c;${Buffer.from('mirrorgram doctor').toString('base64')}\x07`);
  assert.equal(enableBracketedPaste(wtCaps), '\x1b[?2004h');
  assert.equal(disableBracketedPaste(wtCaps), '\x1b[?2004l');
  assert.match(formatTerminalCapsSummary(wtCaps), /Light bg/);

  const nonTty = getTerminalCaps({ isTTY: false }, { env: { WT_SESSION: '123' }, isTTY: false, argv: [] });
  assert.equal(wrapSync('hello', nonTty), 'hello');
  assert.equal(link('Release', 'https://example.com', nonTty), 'Release');
  assert.equal(setTabTitle('MirrorGram', nonTty), '');
  assert.equal(copyClipboardOsc52('abc', nonTty), '');
  assert.equal(enableBracketedPaste(nonTty), '');

  const noAnim = getTerminalCaps(
    { isTTY: true },
    { env: { WT_SESSION: '123', MIRRORGRAM_NO_ANIM: '1' }, isTTY: true, argv: [] }
  );
  assert.equal(noAnim.noAnim, true);

  const noColor = getTerminalCaps(
    { isTTY: true },
    { env: { WT_SESSION: '123', NO_COLOR: '1' }, isTTY: true, argv: [] }
  );
  assert.equal(noColor.color16, false);
  assert.equal(noColor.truecolor, false);
});
