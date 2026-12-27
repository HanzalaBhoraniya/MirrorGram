import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import {
  ChatUI,
  ComposerController,
  buildShortcutsCardLines,
  completeLocalPath,
  completeSlashCommand,
  createChatTheme,
  filterChannelCompletions,
  filterSlashCommands,
  formatCollapsibleLines,
  formatCompactToolCall,
  formatCompactToolSummary,
  renderChoiceLines,
  renderComposerLines,
  renderHeaderLines,
  renderInlineMarkdown,
  renderStatusStripLine,
  stepInlineChoice,
  stripAnsiText,
  visibleLength,
  type ChatStatusMeta,
  type ChatUiInputLike,
  type ChatUiStreamLike,
} from '../src/core/chat_ui.ts';
import { db, initializeCoreStorage } from '../src/core/db.ts';
import { formatScorecardLines } from '../src/core/progress.ts';

const BASE_STATUS: ChatStatusMeta = {
  modelMode: 'auto',
  modelId: 'gemini-3.5-flash-lite',
  sessionTokens: 120,
  localSavedCount: 2,
};

const TEST_AI_CONFIG: ResolvedAiConfig = {
  chat: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIzaSyTestFakeKeyForRedaction0123456789',
  },
  fallback: null,
  stt: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIzaSyTestFakeKeyForRedaction0123456789',
  },
  configured: true,
  sttConfigured: true,
  modelMode: 'auto',
  sources: {
    provider: 'gemini',
    apiKey: 'env:GEMINI_API_KEY',
    model: 'auto',
  },
};

function makeMockTty(columns = 80): {
  stdin: ChatUiInputLike & EventEmitter & { rawHistory: boolean[]; isRaw: boolean };
  stdout: ChatUiStreamLike & EventEmitter & { output: string };
} {
  const stdinEmitter = new EventEmitter() as ChatUiInputLike &
    EventEmitter & { rawHistory: boolean[]; isRaw: boolean };
  stdinEmitter.isTTY = true;
  stdinEmitter.isRaw = false;
  stdinEmitter.rawHistory = [];
  stdinEmitter.setRawMode = (mode: boolean) => {
    stdinEmitter.isRaw = mode;
    stdinEmitter.rawHistory.push(mode);
  };
  stdinEmitter.resume = () => {};
  stdinEmitter.pause = () => {};

  const stdoutEmitter = new EventEmitter() as ChatUiStreamLike & EventEmitter & { output: string };
  stdoutEmitter.isTTY = true;
  stdoutEmitter.columns = columns;
  stdoutEmitter.output = '';
  stdoutEmitter.write = (chunk: string) => {
    stdoutEmitter.output += chunk;
    return true;
  };

  return { stdin: stdinEmitter, stdout: stdoutEmitter };
}

test('composer invariants: zero rounded corners, zero vertical walls, strictly one hairline BELOW input', () => {
  const theme = createChatTheme({ color: true, unicode: true, isTty: true, env: { COLORTERM: 'truecolor' } });

  const idle = renderComposerLines(
    {
      buffer: '',
      cursor: 0,
      focused: true,
      slashOpen: false,
      slashMatches: [],
      slashSelected: 0,
      statusMeta: BASE_STATUS,
    },
    80,
    theme
  );

  const joined = idle.lines.map(stripAnsiText).join('\n');
  for (const forbidden of ['╭', '╮', '╰', '╯', '│', '⎿']) {
    assert.equal(joined.includes(forbidden), false, `Must not include forbidden char "${forbidden}"`);
  }
  assert.equal(idle.lines[0], '', 'Line 0 must be blank breathing space (no top border)');
  assert.match(stripAnsiText(idle.lines[1]), /^❯\s+Ask MirrorGram anything/, 'Input prompt sits directly under blank line');
  assert.equal(stripAnsiText(idle.lines[2]), '─'.repeat(80), 'Hairline sits strictly BELOW input');
  assert.ok(idle.lines[2].includes(theme.cRuleIdle), 'Idle hairline uses muted color');

  // Active typing swaps hairline color to MirrorGram blue
  const active = renderComposerLines(
    {
      buffer: 'list channels',
      cursor: 13,
      focused: true,
      slashOpen: false,
      slashMatches: [],
      slashSelected: 0,
      statusMeta: BASE_STATUS,
    },
    80,
    theme
  );
  assert.equal(stripAnsiText(active.lines[2]), '─'.repeat(80));
  assert.ok(active.lines[2].includes(theme.cRuleActive), 'Active typing hairline uses #2AABEE');

  // Slash open reverts hairline to idle
  const slashOpen = renderComposerLines(
    {
      buffer: '/m',
      cursor: 2,
      focused: true,
      slashOpen: true,
      slashMatches: filterSlashCommands('/m'),
      slashSelected: 0,
      statusMeta: BASE_STATUS,
    },
    80,
    theme
  );
  assert.ok(slashOpen.lines[2].includes(theme.cRuleIdle), 'Slash-open hairline stays muted');
  assert.ok(slashOpen.lines.length > 4, 'Slash menu renders below hairline');
});

test('slash command filtering, Tab completion, unknown slash command, and ? shortcuts toggle (0 AI calls)', () => {
  assert.equal(filterSlashCommands('/').length, 6, 'Root slash caps visible items at 6');
  const mMatches = filterSlashCommands('/m').map((c) => c.command);
  assert.deepEqual(mMatches, ['/mode', '/model', '/memory', '/manual', '/theme', '/compact']);
  assert.equal(completeSlashCommand('/m', 0), '/mode');
  assert.equal(completeSlashCommand('/m', 1), '/model');
  assert.equal(filterSlashCommands('hello').length, 0);

  const composer = new ComposerController();
  // ? on empty buffer toggles shortcuts
  assert.deepEqual(composer.handleKey('?', { sequence: '?' }), { kind: 'toggle_shortcuts' });

  // Type `/m`, Tab completes to `/mode`, Enter executes slash
  composer.handleKey('/', { sequence: '/' });
  composer.handleKey('m', { sequence: 'm' });
  assert.equal(composer.slashOpen, true);
  composer.handleKey(undefined, { name: 'tab' });
  assert.equal(composer.buffer, '/mode');
  const execAction = composer.handleKey(undefined, { name: 'return' });
  assert.deepEqual(execAction, { kind: 'slash', command: '/mode', raw: '/mode' });

  // Unknown slash command passes through cleanly for inline notice
  for (const ch of '/unknown') composer.handleKey(ch, { sequence: ch });
  const unkAction = composer.handleKey(undefined, { name: 'return' });
  assert.deepEqual(unkAction, { kind: 'slash', command: '/unknown', raw: '/unknown' });

  // ? inside non-empty text inserts literal '?'
  composer.handleKey('w', { sequence: 'w' });
  composer.handleKey('h', { sequence: 'h' });
  composer.handleKey('y', { sequence: 'y' });
  composer.handleKey('?', { sequence: '?' });
  assert.equal(composer.buffer, 'why?');
});

test('width safety at cols = 48, 80, and 120', () => {
  const theme = createChatTheme({ color: true, unicode: true, isTty: true, env: { COLORTERM: 'truecolor' } });

  for (const cols of [48, 80, 120]) {
    const header = renderHeaderLines({
      version: '1.0.4',
      cwd: '/very/deep/nested/directory/path/that/could/overflow/narrow/termux/screens',
      statusMeta: BASE_STATUS,
      columns: cols,
      theme,
    });
    for (const line of header) {
      assert.ok(visibleLength(line) <= cols, `Header line exceeded ${cols}: ${stripAnsiText(line)}`);
    }

    const composer = renderComposerLines(
      {
        buffer: 'download videos from my very long channel name from #10 to #200 into ./some/long/folder',
        cursor: 20,
        focused: true,
        slashOpen: false,
        slashMatches: [],
        slashSelected: 0,
        statusMeta: BASE_STATUS,
      },
      cols,
      theme
    );
    for (const line of composer.lines) {
      assert.ok(visibleLength(line) <= cols, `Composer line exceeded ${cols}: ${stripAnsiText(line)}`);
    }

    const status = renderStatusStripLine(BASE_STATUS, cols, theme);
    assert.ok(visibleLength(status) <= cols, `Status strip exceeded ${cols}`);
    if (cols < 64) {
      assert.equal(stripAnsiText(status).includes('local'), false, 'Drops optional (N local) on narrow screens');
    }

    const choices = renderChoiceLines(
      {
        title: 'Proceed with downloading 25 videos from Course Vault into ./downloads/lectures?',
        details: ['Step 1: download.range [confirm]'],
        command: 'mirrorgram download --channel "Course Vault" --from 10 --to 35 --dir ./downloads/lectures',
        warnings: ['Low disk space warning on target volume'],
        options: ['Yes, run this', 'Preview only (--dry-run)', 'No, cancel'],
        allowCustom: true,
      },
      1,
      cols,
      theme
    );
    for (const line of choices) {
      assert.ok(visibleLength(line) <= cols, `Choice line exceeded ${cols}: ${stripAnsiText(line)}`);
    }

    const card = buildShortcutsCardLines(cols, theme);
    for (const line of card) {
      assert.ok(visibleLength(line) <= cols, `Shortcuts card line exceeded ${cols}`);
    }
  }
});

test('ASCII and --no-color fallback emit zero ANSI escapes and pure ASCII glyphs', () => {
  const theme = createChatTheme({ color: false, unicode: false, isTty: false, env: { NO_COLOR: '1', TERM: 'dumb' } });
  assert.equal(theme.color, false);
  assert.equal(theme.unicode, false);
  assert.equal(theme.gPrompt, '>');
  assert.equal(theme.gBullet, '*');
  assert.equal(theme.gBranch, '\\_');
  assert.equal(theme.gRule, '-');

  const comp = renderComposerLines(
    {
      buffer: 'hi',
      cursor: 2,
      focused: true,
      slashOpen: false,
      slashMatches: [],
      slashSelected: 0,
      statusMeta: BASE_STATUS,
    },
    60,
    theme
  );
  const full = comp.lines.join('\n');
  assert.equal(full.includes('\x1b['), false, 'No ANSI escape sequences when color=false');
  assert.equal(full.includes('─'), false, 'ASCII hairline uses "-"');
  assert.equal(full.includes('❯'), false, 'ASCII prompt uses ">"');
  assert.ok(full.includes('-'.repeat(60)), 'Full-width ASCII hairline below input');

  const md = renderInlineMarkdown('Use **bold** and `mirrorgram status`', theme);
  assert.equal(md, 'Use bold and mirrorgram status');
  assert.equal(md.includes('\x1b['), false);
});

test('inline numbered choices: arrows + Enter, digits 1-3, out-of-range, Esc cancel', () => {
  assert.deepEqual(stepInlineChoice(0, 3, undefined, { name: 'down' }), { nextIndex: 1, action: 'move' });
  assert.deepEqual(stepInlineChoice(0, 3, undefined, { name: 'up' }), { nextIndex: 2, action: 'move' });
  assert.deepEqual(stepInlineChoice(1, 3, undefined, { name: 'return' }), { nextIndex: 1, action: 'select' });
  assert.deepEqual(stepInlineChoice(0, 3, '2', { sequence: '2' }), { nextIndex: 1, action: 'select' });
  assert.deepEqual(stepInlineChoice(0, 3, '3', { sequence: '3' }), { nextIndex: 2, action: 'select' });
  assert.deepEqual(stepInlineChoice(0, 3, '9', { sequence: '9' }), { nextIndex: 0, action: 'move' });
  assert.deepEqual(stepInlineChoice(1, 3, undefined, { name: 'escape' }), { nextIndex: 1, action: 'cancel' });
  assert.deepEqual(stepInlineChoice(1, 3, undefined, { ctrl: true, name: 'c' }), { nextIndex: 1, action: 'cancel' });
});

test('multiline (\\+Enter, Ctrl+J), cursor editing, history, double-Ctrl+C, and double-Esc draft clear', () => {
  let clock = 1000;
  const composer = new ComposerController({ now: () => clock });

  // Multiline via `\` + Enter and Ctrl+J
  for (const ch of 'line1\\') composer.handleKey(ch, { sequence: ch });
  composer.handleKey(undefined, { name: 'return' });
  assert.equal(composer.buffer, 'line1\n');
  composer.handleKey(undefined, { ctrl: true, name: 'j' });
  assert.equal(composer.buffer, 'line1\n\n');
  for (const ch of 'line3') composer.handleKey(ch, { sequence: ch });
  const submitted = composer.handleKey(undefined, { name: 'return' });
  assert.deepEqual(submitted, { kind: 'submit', text: 'line1\n\nline3' });

  // History recall with Up / Down
  composer.handleKey(undefined, { name: 'up' });
  assert.equal(composer.buffer, 'line1\n\nline3');

  // Double-Esc clears draft
  composer.handleKey(undefined, { name: 'escape' });
  assert.equal(composer.hint, 'Press Esc again to clear draft');
  clock += 300;
  composer.handleKey(undefined, { name: 'escape' });
  assert.equal(composer.buffer, '');

  // Double-Ctrl+C exit window (2s)
  for (const ch of 'draft') composer.handleKey(ch, { sequence: ch });
  const firstCtrlC = composer.handleKey(undefined, { ctrl: true, name: 'c' });
  assert.equal(firstCtrlC.kind, 'redraw');
  assert.equal(composer.buffer, '');
  assert.equal(composer.hint, 'Press Ctrl+C again to exit');

  clock += 2500; // expired window
  const afterExpire = composer.handleKey(undefined, { ctrl: true, name: 'c' });
  assert.equal(afterExpire.kind, 'redraw');

  clock += 500; // inside window
  const exitAction = composer.handleKey(undefined, { ctrl: true, name: 'c' });
  assert.deepEqual(exitAction, { kind: 'exit' });

  // Cursor editing: Ctrl+W / Ctrl+A / Ctrl+E / Ctrl+U
  for (const ch of 'hello world') composer.handleKey(ch, { sequence: ch });
  composer.handleKey(undefined, { ctrl: true, name: 'w' });
  assert.equal(composer.buffer, 'hello');
  composer.handleKey(undefined, { ctrl: true, name: 'a' });
  assert.equal(composer.cursor, 0);
  composer.handleKey(undefined, { ctrl: true, name: 'e' });
  assert.equal(composer.cursor, 5);
  composer.handleKey(undefined, { ctrl: true, name: 'u' });
  assert.equal(composer.buffer, '');
});

test('ChatUI: Esc aborts active withThinking, withSuspendedRawMode restores raw/cursor on throw, and redacts secrets', async () => {
  const { stdin, stdout } = makeMockTty(80);
  const ui = new ChatUI({
    version: '1.0.4',
    stdin,
    stdout,
    color: true,
    unicode: true,
    osc: true,
    env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    getStatusMeta: () => BASE_STATUS,
  });

  // Tool output uses U+2514 (└) not ⎿, and redacts AIza / AQ. secrets
  const badKeyA = 'AIzaSySECRETKEY1234567890abcdefghijklmnop';
  const badKeyB = 'AQ.SECRETKEY1234567890abcdefghij';
  assert.equal(formatCompactToolCall('channel.list', { query: badKeyA }).includes('AIzaSySECRETKEY'), false);
  assert.equal(formatCompactToolSummary('channel.list', { message: badKeyB }).includes('AQ.SECRETKEY'), false);

  ui.onUserMessage(`here is ${badKeyA} and ${badKeyB}`);
  ui.onAssistantMessage(`reply **ok** \`cmd\` ${badKeyA}`, { localFastPath: true, totalTokens: 0 });
  ui.onToolStart('channel.list', { role: 'source' });
  ui.onToolEnd('channel.list', { channels: [{ title: 'Course Vault' }, { title: 'Notes' }] });
  ui.onFailover({ failedModel: 'gemini-4-helium', nextModel: 'gemini-3.5-flash-lite', reason: 'timed out (12s)' });

  const stripped = stripAnsiText(stdout.output);
  assert.equal(stripped.includes('AIzaSySECRETKEY'), false, 'AIza secret redacted from transcript');
  assert.equal(stripped.includes('AQ.SECRETKEY'), false, 'AQ. secret redacted from transcript');
  assert.equal(stripped.includes('└'), true, 'Uses U+2514 branch glyph');
  assert.equal(stripped.includes('⎿'), false, 'Never uses U+23BF glyph');
  assert.equal(stripped.includes('switched from gemini-4-helium'), true, 'Failover sub-line rendered');
  assert.equal(stripped.includes('0 tok · local'), true, 'Zero-token local badge rendered');

  // Esc aborts active AbortController in withThinking
  let signalAborted = false;
  const thinkPromise = ui.withThinking('Thinking', ({ signal }) => {
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        signalAborted = true;
        const err = new Error('Cancelled.');
        err.name = 'AbortError';
        reject(err);
      });
    });
  });
  stdin.emit('keypress', undefined, { name: 'escape' });
  const thinkRes = await thinkPromise;
  assert.equal(signalAborted, true);
  assert.equal(thinkRes.cancelled, true);
  assert.ok(stripAnsiText(stdout.output).includes('Cancelled after'));

  // withSuspendedRawMode restores rawMode & cursor even when callback throws
  (ui as unknown as { enterRawMode: () => void }).enterRawMode();
  assert.equal(stdin.isRaw, true);
  await assert.rejects(
    () =>
      ui.withSuspendedRawMode(async () => {
        assert.equal(stdin.isRaw, false, 'Raw mode exited during suspended sub-flow');
        throw new Error('boom');
      }),
    /boom/
  );
  assert.equal(stdin.isRaw, true, 'Raw mode restored after thrown error');
  ui.close();
  assert.equal(stdin.isRaw, false, 'Raw mode disabled on close()');
  assert.ok(stdout.output.includes('\x1b[?25h'), 'Cursor restored on close()');
});

test('runTwoStageAgentLoop integrates AgentChatUiAdapter hooks, dry_run plan, cancellation, and SessionMemory /clear', async () => {
  const memory = createSessionMemory();
  const events: string[] = [];
  const adapter = {
    onToolStart: (tool: string) => events.push(`start:${tool}`),
    onToolEnd: (tool: string) => events.push(`end:${tool}`),
  };

  // 1) Local fast-read emits onToolStart/onToolEnd with 0 AI calls
  const fastRes = await runTwoStageAgentLoop({
    userRequest: 'list channels',
    config: TEST_AI_CONFIG,
    sessionMemory: memory,
    ui: adapter,
    runReadTool: async () => ({ channels: [{ title: 'Course Vault', channel_id: '-100123' }] }),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });
  assert.equal(fastRes.status, 'local_tool');
  assert.equal(fastRes.localFastPath, true);
  assert.deepEqual(events, ['start:channel.list', 'end:channel.list']);
  assert.equal(memory.facts.lastChannel?.title, 'Course Vault');

  // Clearing session memory wipes remembered facts immediately
  memory.clear();
  assert.equal(memory.facts.lastChannel, undefined);
  assert.equal(memory.turns.length, 0);

  // 2) confirmPlan returning 'dry_run' produces dry_run_plan without executing
  const dryRes = await runTwoStageAgentLoop({
    userRequest: 'download #1 to #5 from Course Vault',
    config: TEST_AI_CONFIG,
    sessionMemory: memory,
    checkPrerequisites: () => null,
    ui: adapter,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['download'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
    callAiStage2: async () => ({
      text: JSON.stringify({
        type: 'confirm_plan',
        summary: 'Download videos #1 to #5 from Course Vault',
        steps: [{ tool: 'download.range', args: { channel: 'Course Vault', from: '1', to: '5' }, warnings: [] }],
        notes: [],
      }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'dry_run',
  });
  assert.equal(dryRes.status, 'dry_run_plan');
  assert.ok(dryRes.plan);

  // 3) AbortError from Stage 1 cancels cleanly without triggering onError
  let errorCalled = false;
  const cancelRes = await runTwoStageAgentLoop({
    userRequest: 'summarize my archive',
    config: TEST_AI_CONFIG,
    onError: () => {
      errorCalled = true;
    },
    callAiStage1: async () => {
      const err = new Error('Cancelled.');
      err.name = 'AbortError';
      throw err;
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });
  assert.equal(cancelRes.status, 'cancelled');
  assert.equal(errorCalled, false);
});

test('bracketed paste pill prevents premature Enter submit and expands payload cleanly on submit', () => {
  const composer = new ComposerController();
  composer.handleKey(undefined, { sequence: '\x1b[200~first line\nsecond line\nthird line\x1b[201~' });
  assert.equal(composer.buffer, '[Pasted 3 lines]');
  assert.equal(composer.hint, 'Pasted 3 lines');
  const submitted = composer.handleKey(undefined, { name: 'return' });
  assert.deepEqual(submitted, {
    kind: 'submit',
    text: 'first line\nsecond line\nthird line',
  });

  // Chunked paste spanning multiple keypress events
  composer.handleKey(undefined, { sequence: '\x1b[200~alpha\n' });
  assert.equal(composer.pasting, true);
  composer.handleKey(undefined, { name: 'return', sequence: '\r' }); // must NOT submit!
  composer.handleKey(undefined, { sequence: 'beta\x1b[201~' });
  assert.equal(composer.pasting, false);
  assert.equal(composer.buffer, '[Pasted 3 lines]');
  assert.deepEqual(composer.handleKey(undefined, { name: 'return' }), {
    kind: 'submit',
    text: 'alpha\n\nbeta',
  });
});

test('Kitty Shift+Enter newline is strictly gated behind kittyKeyboard capability', () => {
  const desktop = new ComposerController({ kittyKeyboard: true });
  desktop.handleKey('a', { sequence: 'a' });
  desktop.handleKey(undefined, { sequence: '\x1b[13;2u' });
  desktop.handleKey('b', { sequence: 'b' });
  assert.equal(desktop.buffer, 'a\nb');

  const legacy = new ComposerController({ kittyKeyboard: false });
  legacy.handleKey('a', { sequence: 'a' });
  legacy.handleKey(undefined, { sequence: '\x1b[13;2u' });
  assert.equal(legacy.buffer, 'a');
});

test('@channel autocomplete, local folder Tab completion, ghost suggestion Tab, and Ctrl+O collapsible output', () => {
  const channels = [
    { id: '-1001', title: 'Course Vault', alias: 'course_vault' },
    { id: '-1002', title: 'Design Notes', alias: 'design' },
    { id: '-1003', title: 'Audio Archive' },
  ];

  // @channel filter
  const found = filterChannelCompletions('sync @cou', 9, channels);
  assert.ok(found);
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].alias, 'course_vault');

  const composer = new ComposerController({
    getChannels: () => channels,
    getGhostSuggestion: () => 'export "Course Vault" as PDF',
    readdirImpl: () =>
      [
        { name: 'videos', isDirectory: () => true },
        { name: 'readme.txt', isDirectory: () => false },
      ] as unknown as import('fs').Dirent[],
  });

  // Ghost suggestion fills on Tab when empty
  assert.equal(composer.activeGhost, 'export "Course Vault" as PDF');
  composer.handleKey(undefined, { name: 'tab' });
  assert.equal(composer.buffer, 'export "Course Vault" as PDF');
  composer.resetForNextTurn();

  // @channel Tab insertion
  for (const ch of 'download @des') composer.handleKey(ch, { sequence: ch });
  assert.equal(composer.channelOpen, true);
  composer.handleKey(undefined, { name: 'tab' });
  assert.equal(composer.buffer, 'download @design ');
  composer.resetForNextTurn();

  // Local folder Tab completion
  const folderComp = completeLocalPath('save ./vi', 9, () =>
    [
      { name: 'videos', isDirectory: () => true },
      { name: 'notes.md', isDirectory: () => false },
    ] as unknown as import('fs').Dirent[]
  );
  assert.ok(folderComp);
  assert.equal(folderComp.nextBuffer, 'save ./videos/');

  // Ctrl+O action
  assert.deepEqual(composer.handleKey(undefined, { ctrl: true, name: 'o' }), { kind: 'toggle_expand' });

  // Collapsible long output (>15 lines -> first 6 + hint)
  const longLines = Array.from({ length: 22 }, (_, i) => `line ${i + 1}`);
  const folded = formatCollapsibleLines(longLines, false, { gEllipsis: '…', gSep: '·' });
  assert.equal(folded.hiddenCount, 16);
  assert.equal(folded.shown.length, 7);
  assert.match(folded.shown[6], /16 more lines · Ctrl\+O to expand/);
  const expanded = formatCollapsibleLines(longLines, true, { gEllipsis: '…', gSep: '·' });
  assert.equal(expanded.hiddenCount, 0);
  assert.equal(expanded.shown.length, 22);
});

test('themes (light, high-contrast, auto) and compact density preserve single-hairline invariant', () => {
  const light = createChatTheme({
    mode: 'light',
    color: true,
    unicode: true,
    isTty: true,
    env: { COLORTERM: 'truecolor' },
  });
  assert.equal(light.resolvedVariant, 'light');
  assert.ok(light.cUserBg.includes('48;2;235;238;242'));
  assert.ok(light.cSky.includes('38;2;0;119;182'));

  const hc = createChatTheme({
    mode: 'high-contrast',
    color: true,
    unicode: true,
    isTty: true,
    env: { COLORTERM: 'truecolor' },
  });
  assert.equal(hc.resolvedVariant, 'high-contrast');

  const autoLight = createChatTheme({
    mode: 'auto',
    color: true,
    unicode: true,
    isTty: true,
    env: { COLORTERM: 'truecolor', COLORFGBG: '0;15' },
  });
  assert.equal(autoLight.resolvedVariant, 'light');

  const compactRendered = renderComposerLines(
    {
      buffer: 'hi',
      cursor: 2,
      focused: true,
      slashOpen: false,
      slashMatches: [],
      slashSelected: 0,
      compact: true,
      statusMeta: BASE_STATUS,
    },
    52,
    light
  );
  const plain = compactRendered.lines.map(stripAnsiText).join('\n');
  for (const forbidden of ['╭', '╮', '╰', '╯', '│']) {
    assert.equal(plain.includes(forbidden), false);
  }
  assert.equal(stripAnsiText(compactRendered.lines[0]), '❯ hi', 'Compact drops top blank breathing line');
  assert.equal(stripAnsiText(compactRendered.lines[1]), '─'.repeat(52), 'Single hairline directly below input');
});

test('assistant_prompt_history redacts API keys, skips OTPs & consecutive dups, and clears cleanly', async () => {
  await initializeCoreStorage();
  db.clearPromptHistory();
  assert.equal(db.addPromptHistory('/clear'), false);
  assert.equal(db.addPromptHistory('/exit'), false);
  assert.equal(db.addPromptHistory('my login code is 123456'), false);
  assert.equal(db.addPromptHistory('check channels'), true);
  assert.equal(db.addPromptHistory('check channels'), false); // consecutive dup skipped
  assert.equal(db.addPromptHistory('key AIzaSySECRETKEY1234567890abcdefghijklmnop test'), true);

  const hist = db.listPromptHistory(30);
  assert.equal(hist.length, 2);
  assert.equal(hist[0], 'check channels');
  assert.equal(hist[1].includes('AIzaSySECRETKEY'), false);

  db.clearPromptHistory();
  assert.equal(db.listPromptHistory(30).length, 0);
});

test('formatScorecardLines emits standardized 2-3 line summary and strips ANSI when color=false', () => {
  const lines = formatScorecardLines({
    title: 'Download',
    saved: 12,
    skipped: 3,
    failed: 0,
    totalBytes: 1024 * 1024 * 45,
    elapsedMs: 12_500,
    outputPath: './Downloads/Course',
    color: false,
    unicode: true,
    stream: { isTTY: false, write: () => true },
  });
  assert.equal(lines.length, 3);
  assert.equal(lines[0], '✓ Download complete');
  assert.match(lines[1], /12 saved · 3 skipped · 0 failed · 45\.0 MB/);
  assert.equal(lines[2], '  Output: ./Downloads/Course');
  for (const ln of lines) {
    assert.equal(ln, stripAnsiText(ln));
  }
});

