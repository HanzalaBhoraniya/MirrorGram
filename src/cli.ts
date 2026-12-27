#!/usr/bin/env bun
import 'dotenv/config';
import * as p from '@clack/prompts';
import { Command } from 'commander';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import packageJson from '../package.json' with { type: 'json' };
import { consumeAgentManualRedirect } from './commands/agent/do.ts';
import { registerAgentCommands, registerDoAliasCommand } from './commands/agent/index.ts';
import { registerAiCommands } from './commands/ai/index.ts';
import { formatGeminiHeaderBadge } from './commands/ai/status.ts';
import { registerAuditCommands } from './commands/audit/index.ts';
import { registerAuthCommands } from './commands/auth/index.ts';
import { registerAwayCommands } from './commands/away/index.ts';
import { registerBackupCommands } from './commands/backup/index.ts';
import { registerBroadcastCommands } from './commands/broadcast/index.ts';
import { registerCatalogCommands } from './commands/catalog/index.ts';
import { registerChannelCommands } from './commands/channel/index.ts';
import { registerChatCommands } from './commands/chat/index.ts';
import { registerCleanCommands } from './commands/clean/index.ts';
import { registerDownloadCommands } from './commands/download/index.ts';
import { registerDoctorCommand } from './commands/doctor.ts';
import { registerExportCommands } from './commands/export/index.ts';
import { registerGroupCommands } from './commands/group/index.ts';
import { registerInboxCommands } from './commands/inbox/index.ts';
import { registerLaunchCommands } from './commands/launch/index.ts';
import { registerMcpCommands } from './commands/mcp/index.ts';
import { registerMsgCommands } from './commands/msg/index.ts';
import { registerRebrandCommands } from './commands/rebrand/index.ts';
import { registerScheduleCommands } from './commands/schedule/index.ts';
import { registerWatchCommands } from './commands/watch/index.ts';
import { getCachedGeminiStatus } from './core/ai_client.ts';
import { loadMirrorGramConfig } from './core/config.ts';
import { closeCoreStorage, db, initializeCoreStorage } from './core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from './core/output.ts';
import {
  DEFAULT_REMEDIATION,
  buildPrerequisitePrompt,
  isMissingPrerequisiteError,
} from './core/prerequisites.ts';
import {
  CREATOR_NAME,
  CREDIT_UTF8,
  REPO_SHORT_URL,
  REPO_URL,
} from './core/progress.ts';
import { runWindowsStartupSelfInstallCheck } from './core/self_install.ts';
import { getTerminalCaps, link } from './core/terminal_caps.ts';
import {
  checkForCachedUpdate,
  compareSemver,
  readUpdateCache,
  runSelfUpdate,
  UPDATE_CACHE_TTL_MS,
  writeUpdateCache,
  type UpdateResult,
} from './core/updater.ts';

interface CommandDomain {
  name: string;
  description: string;
  implemented: boolean;
}

export const ALL_DOMAINS: readonly CommandDomain[] = [
  { name: 'auth', description: 'Manage Telegram accounts, encrypted vault, sessions, and login health', implemented: true },
  { name: 'channel', description: 'Discover, import, create, audit, and repair channels', implemented: true },
  { name: 'backup', description: 'Run adaptive forwarding, protected relay, Forum Topics, and catch-up sync', implemented: true },
  { name: 'download', description: 'Download Telegram media with parallel DC workers, filters & templates', implemented: true },
  { name: 'catalog', description: 'Build visual PDF catalogs, photo books, and image list channels', implemented: true },
  { name: 'rebrand', description: 'Configure entity-safe caption rebranding and video covers', implemented: true },
  { name: 'export', description: 'Export chat history (JSON/NDJSON/MD/HTML), media, and member lists', implemented: true },
  { name: 'watch', description: 'Watch source channels and mirror incoming posts live in real time', implemented: true },
  { name: 'group', description: 'Manage reusable recipient contact groups from DM dialogs & usernames', implemented: true },
  { name: 'broadcast', description: 'Send paced, spintax-personalized DM campaigns with PEER_FLOOD guardrails', implemented: true },
  { name: 'inbox', description: 'Triage unread dialogs, bulk mark read, and mute/unmute inactive chats', implemented: true },
  { name: 'clean', description: 'Safely delete self-authored messages, service notices, and dead-account DMs', implemented: true },
  { name: 'schedule', description: 'Queue native server-side scheduled messages and quick Saved Messages notes', implemented: true },
  { name: 'away', description: 'Run a cooldown-protected auto-responder for incoming private DMs', implemented: true },
  { name: 'ai', description: 'Optional Gemini AI: setup, live model picker, status, transcribe, digest, index & ask', implemented: true },
  { name: 'agent', description: 'AI Assistant (Gemini) — 2-stage router to inspect, clarify, confirm & run safely', implemented: true },
  { name: 'mcp', description: 'Run local stdio JSON-RPC 2.0 MCP server for Claude Desktop, Cursor & Codex', implemented: true },
  { name: 'launch', description: 'Run preflight rule, slowmode, permission & mod-bot checks on a group', implemented: true },
  { name: 'audit', description: 'Verify SQLite DB integrity, snapshots, and redacted logs', implemented: true },
  { name: 'doctor', description: 'Run local runtime, DB, Telegram, Gemini AI, terminal & disk diagnostics', implemented: true },
];

const INTERACTIVE_DOMAINS: readonly CommandDomain[] = ALL_DOMAINS.filter(
  (d) => d.name !== 'mcp' && d.name !== 'agent'
);

function readPackageVersion(): string {
  if (typeof packageJson?.version === 'string' && packageJson.version.trim()) {
    return packageJson.version.trim();
  }
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(currentDir, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function shouldUseColorFromArgv(argv: string[]): boolean {
  if (argv.includes('--no-color')) return false;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  return Boolean(process.stdout.isTTY);
}

function formatBanner(version: string, useColor: boolean): string {
  const c = createColorizer(useColor);
  return [
    `${c.bold(c.cyan('MirrorGram CLI'))} ${c.dim(`v${version}`)}`,
    c.dim('Standalone Telegram archiver, live mirror daemon, protected relay, exporter & media downloader'),
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parsePreviewServerArgs(argv: string[]): { port: number; host: string } | null {
  let port: number | null = null;
  let host = '127.0.0.1';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        port = parsed;
      }
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        port = parsed;
      }
    } else if (arg === '--host' && i + 1 < argv.length) {
      host = String(argv[++i] || '127.0.0.1').trim() || '127.0.0.1';
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length).trim() || '127.0.0.1';
    }
  }

  if (port === null && process.env.npm_config_port) {
    const firstNum = Number(argv[0]);
    if (Number.isInteger(firstNum) && firstNum > 0 && firstNum <= 65535) {
      port = firstNum;
      if (argv[1] && !argv[1].startsWith('-')) {
        host = argv[1].trim() || '127.0.0.1';
      }
    } else {
      const envPort = Number(process.env.npm_config_port);
      if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
        port = envPort;
      }
    }
  }

  if (
    port === null &&
    argv.length === 0 &&
    process.env.npm_lifecycle_event === 'dev' &&
    !process.stdout.isTTY &&
    /\.run\.app$/i.test(String(process.env.APP_URL || '').replace(/^https?:\/\//, '').split('/')[0])
  ) {
    return { port: 3000, host: '0.0.0.0' };
  }

  if (port === null) return null;
  return { port, host };
}

function startCliPreviewServer(version: string, port: number, host: string): void {
  const config = loadMirrorGramConfig();
  const domainRows = ALL_DOMAINS.map(
    (d) =>
      `<tr><td class="cmd">${escapeHtml(d.name)}</td><td class="badge">${
        d.implemented ? 'ready' : 'planned'
      }</td><td class="desc">${escapeHtml(d.description)}</td></tr>`
  ).join('');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MirrorGram CLI v${escapeHtml(version)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: #0b0f14;
      color: #e6edf3;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      display: grid;
      place-items: center;
      padding: 24px;
    }
    main {
      width: min(860px, 100%);
      background: #111821;
      border: 1px solid #243242;
      border-radius: 12px;
      padding: 28px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
    }
    h1 { margin: 0 0 6px; font-size: 20px; color: #56d4ff; }
    .sub { margin: 0 0 20px; color: #8b9bb0; font-size: 13px; line-height: 1.5; }
    .box {
      background: #0b0f14;
      border: 1px solid #1e2a38;
      border-radius: 8px;
      padding: 14px 16px;
      margin-bottom: 18px;
      font-size: 13px;
      line-height: 1.65;
    }
    .prompt { color: #56d4ff; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    td { padding: 7px 0; border-bottom: 1px solid #1b2532; vertical-align: top; }
    tr:last-child td { border-bottom: 0; }
    .cmd { width: 110px; color: #7ee787; font-weight: 600; }
    .badge { width: 84px; color: #56d4ff; font-size: 12px; }
    .desc { color: #c9d6e3; }
    .meta { margin-top: 18px; font-size: 12px; color: #7b8ca0; }
  </style>
</head>
<body>
  <main>
    <h1>MirrorGram CLI v${escapeHtml(version)}</h1>
    <p class="sub">All 19 CLI domains ready — auth vault, channels, adaptive backup + Forum Topics, parallel swarm downloader + video picker, catalogs, rebrand, universal exporter, live watch daemon, contact groups, DM broadcaster, inbox triage, chat hygiene, native scheduler + note, away responder, Gemini AI workflows, 2-stage AI Assistant (do), stdio MCP server, group launch check, audit &amp; self-updater.</p>
    <div class="box">
      <div><span class="prompt">$</span> mirrorgram auth login | status | logout | vault</div>
      <div><span class="prompt">$</span> mirrorgram channel list | import | create | permissions | repair</div>
      <div><span class="prompt">$</span> mirrorgram backup run [--topic &lt;id&gt;] | sync | audit</div>
      <div><span class="prompt">$</span> mirrorgram watch [-s &lt;src&gt; -d &lt;dest&gt;] [--ai-filter &quot;...&quot;] [--translate es] [--rebrand]</div>
      <div><span class="prompt">$</span> mirrorgram download --pick &nbsp;|&nbsp; --from &lt;id|url&gt; --to &lt;id|url&gt; --dir &lt;folder&gt;</div>
      <div><span class="prompt">$</span> mirrorgram do &quot;download videos from ... into ...&quot; &nbsp;|&nbsp; mirrorgram agent</div>
      <div><span class="prompt">$</span> mirrorgram ai setup | model | status | transcribe | digest | index | ask &quot;...&quot;</div>
      <div><span class="prompt">$</span> mirrorgram launch check -c &lt;group&gt; &nbsp;|&nbsp; mirrorgram mcp [--allow-send]</div>
      <div><span class="prompt">$</span> mirrorgram group create | add [--from-dialogs] | broadcast run [-g &lt;groups&gt;]</div>
      <div><span class="prompt">$</span> mirrorgram inbox unread | clean my-messages | schedule add | away -m &quot;...&quot;</div>
      <div><span class="prompt">$</span> mirrorgram export [-s &lt;channel&gt;] [--format json|ndjson|md|html] [--with-media]</div>
      <div><span class="prompt">$</span> mirrorgram audit db | logs &nbsp;&nbsp;|&nbsp;&nbsp; mirrorgram -U / update --check</div>
    </div>
    <table>${domainRows}</table>
    <div class="meta">Workspace: ${escapeHtml(config.dataDir)}</div>
  </main>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  server.listen(port, host, () => {
    console.log(formatBanner(version, shouldUseColorFromArgv([])));
    console.log(`CLI preview reference listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function handleSelfUpdateCommand(
  cmd: Command,
  version: string,
  opts: { check?: boolean; force?: boolean; full?: boolean } = {}
): Promise<void> {
  const globalOpts = resolveGlobalOptions(cmd);
  const c = createColorizer(globalOpts.color);

  const result = await runSelfUpdate({
    currentVersion: version,
    checkOnly: Boolean(opts.check),
    dryRun: globalOpts.dryRun,
    force: Boolean(opts.force),
    full: Boolean(opts.full),
    progress: globalOpts.json
      ? false
      : { json: globalOpts.json, color: globalOpts.color, noAnim: globalOpts.noAnim },
  });

  if (!globalOpts.dryRun) {
    writeUpdateCache({
      checked_at: Date.now(),
      latest_version: result.latest_version,
      release_url: result.release_url,
    });
  }

  if (globalOpts.json) {
    emitJson(result);
    return;
  }

  writeLog(
    globalOpts,
    result.updated ? 'success' : 'info',
    result.updated
      ? c.green(result.message)
      : result.update_available
        ? c.cyan(result.message)
        : result.message
  );
  if (result.updated) {
    writeLog(globalOpts, 'info', `Restart MirrorGram to run v${result.latest_version}.`);
  } else if (result.release_url) {
    const caps = getTerminalCaps(process.stderr, {
      color: globalOpts.color,
      noAnim: globalOpts.noAnim,
      json: globalOpts.json,
    });
    const shownUrl = link(result.release_url, result.release_url, caps);
    writeLog(globalOpts, 'info', `Release page: ${c.dim(shownUrl)}`);
  }
}

export async function runInteractiveUpdateFlow(params: {
  version: string;
  installImmediately?: boolean;
  confirmInstall?: (checkResult: UpdateResult) => Promise<boolean>;
  runUpdate?: typeof runSelfUpdate;
  onCacheWrite?: typeof writeUpdateCache;
  onStatus?: (level: 'info' | 'success' | 'error', msg: string) => void;
  progress?: import('./core/progress.ts').ProgressBaseOptions | false;
}): Promise<{
  updated: boolean;
  updateNotice: { update_available: boolean; latest_version: string } | null;
  latestVersion?: string;
}> {
  const execUpdate = params.runUpdate ?? runSelfUpdate;
  const persistCache = params.onCacheWrite ?? writeUpdateCache;
  const report = params.onStatus ?? (() => {});

  const installNow = async (): Promise<{
    updated: boolean;
    updateNotice: { update_available: boolean; latest_version: string } | null;
    latestVersion?: string;
  }> => {
    const installed = await execUpdate({
      currentVersion: params.version,
      progress: params.progress,
    });
    persistCache({
      checked_at: Date.now(),
      latest_version: installed.latest_version,
      release_url: installed.release_url,
    });
    if (installed.updated) {
      report('success', installed.message);
      return {
        updated: true,
        updateNotice: null,
        latestVersion: installed.latest_version,
      };
    }
    report('info', installed.message);
    return {
      updated: false,
      updateNotice: installed.update_available
        ? { update_available: true, latest_version: installed.latest_version }
        : null,
      latestVersion: installed.latest_version,
    };
  };

  if (params.installImmediately) {
    return await installNow();
  }

  const check = await execUpdate({
    currentVersion: params.version,
    checkOnly: true,
    progress: params.progress,
  });
  persistCache({
    checked_at: Date.now(),
    latest_version: check.latest_version,
    release_url: check.release_url,
  });

  if (!check.update_available) {
    report('success', check.message);
    return { updated: false, updateNotice: null, latestVersion: check.latest_version };
  }

  report('info', check.message);
  if (check.release_url) {
    report('info', `Release page: ${check.release_url}`);
  }

  const confirmed = params.confirmInstall ? await params.confirmInstall(check) : false;
  if (!confirmed) {
    return {
      updated: false,
      updateNotice: { update_available: true, latest_version: check.latest_version },
      latestVersion: check.latest_version,
    };
  }

  return await installNow();
}

export function formatVersionOutput(
  version: string,
  isTty: boolean = Boolean(process.stdout.isTTY),
  isJson: boolean = false
): string {
  return isTty && !isJson
    ? `MirrorGram v${version} — crafted by ${CREATOR_NAME}`
    : version;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

export function suggestCommandName(
  unknown: string,
  candidates: readonly string[] = [...ALL_DOMAINS.map((d) => d.name), 'do', 'update']
): string | null {
  const needle = String(unknown || '').trim().toLowerCase();
  if (!needle) return null;
  let best: string | null = null;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const d = levenshteinDistance(needle, cand.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  const maxAllowed = needle.length <= 4 ? 2 : 3;
  return best && bestDist <= maxAllowed ? best : null;
}

export function createCliProgram(argv: string[] = process.argv): Command {
  const version = readPackageVersion();
  const useColor = shouldUseColorFromArgv(argv);
  const c = createColorizer(useColor);
  const helpCaps = getTerminalCaps(process.stdout, {
    argv,
    color: useColor,
    json: argv.includes('--json'),
  });
  const linkedRepo = link(REPO_URL, REPO_URL, helpCaps);
  const versionOutput = formatVersionOutput(
    version,
    Boolean(process.stdout.isTTY),
    argv.includes('--json')
  );
  const program = new Command();

  program
    .name('mirrorgram')
    .description(
      'Fast, zero-bloat Telegram CLI for archiving, live mirroring, protected-channel relaying, rebranding, exporting, and media downloading.'
    )
    .showSuggestionAfterError(true)
    .version(versionOutput, '-v, --version', 'Display MirrorGram CLI version')
    .option('-U, --update', 'Check for and install the latest MirrorGram CLI release in-place')
    .option('--dry-run', 'Simulate operations without mutating Telegram or SQLite')
    .option('--json', 'Emit structured JSON to stdout and route logs/progress to stderr')
    .option('-y, --yes', 'Skip interactive confirmation prompts (for scripts/cron)')
    .option('--no-color', 'Disable ANSI colors (auto-disabled when stdout is not a TTY)')
    .option('--no-anim', 'Disable spinners, live redraw animations, and pulsing bars')
    .option('--config <path>', 'Path to a mirrorgram.conf configuration file')
    .option('--ignore-config', 'Ignore local and global MirrorGram config files')
    .addHelpText('beforeAll', `\n${formatBanner(version, useColor)}\n`)
    .addHelpText(
      'after',
      `\n${c.dim('Run')} ${c.cyan('mirrorgram <domain> --help')} ${c.dim('for domain subcommands and options.')}\n${c.dim(`${CREDIT_UTF8} · `)}${c.dim(linkedRepo)}\n`
    )
    .action(async (opts: { update?: boolean }, cmd: Command) => {
      if (opts.update) {
        await handleSelfUpdateCommand(cmd, version);
        return;
      }
      cmd.outputHelp();
    });

  // All core domains (+ top-level note shortcut & doctor diagnostics) wired and ready
  registerAuthCommands(program);
  registerChannelCommands(program);
  registerBackupCommands(program);
  registerDownloadCommands(program);
  registerCatalogCommands(program);
  registerRebrandCommands(program);
  registerExportCommands(program);
  registerWatchCommands(program);
  registerGroupCommands(program);
  registerBroadcastCommands(program);
  registerInboxCommands(program);
  registerCleanCommands(program);
  registerScheduleCommands(program);
  registerAwayCommands(program);
  registerAiCommands(program);
  registerAgentCommands(program);
  registerDoAliasCommand(program);
  registerMcpCommands(program);
  registerLaunchCommands(program);
  registerAuditCommands(program);
  registerDoctorCommand(program);
  registerChatCommands(program);
  registerMsgCommands(program);

  // In-place self-updater command (`mirrorgram update [--check] [--force] [--full]`)
  program
    .command('update')
    .description('Check GitHub Releases and self-update the MirrorGram CLI binary in-place')
    .option('--check', 'Only check if a newer release is available without modifying the binary')
    .option('--force', 'Reinstall the latest release even if already on the same version')
    .option('--full', 'Skip delta patching and download the full release binary')
    .action(async (opts: { check?: boolean; force?: boolean; full?: boolean }, cmd: Command) => {
      await handleSelfUpdateCommand(cmd, version, opts);
    });

  if (argv.includes('--json')) {
    const applyJsonErrorHandling = (cmd: Command): void => {
      cmd.configureOutput({
        writeErr: () => {},
        outputError: () => {},
      });
      cmd.exitOverride((err) => {
        if (err.exitCode === 0) {
          return;
        }
        const rawMsg = String(err.message || 'Invalid command usage.').replace(/^error:\s*/i, '').trim();
        throw new CliExitError(rawMsg, 2);
      });
      for (const sub of cmd.commands) {
        applyJsonErrorHandling(sub);
      }
    };
    applyJsonErrorHandling(program);
  }

  return program;
}

export interface LauncherOptionItem {
  value: string;
  label: string;
  hint: string;
}

export function buildTwoDoorLauncherOptions(
  version: string,
  geminiStatus: ReturnType<typeof getCachedGeminiStatus>,
  updateNotice: { update_available: boolean; latest_version: string } | null
): LauncherOptionItem[] {
  const topUpdateOption: LauncherOptionItem[] = updateNotice?.update_available
    ? [
        {
          value: '__self_update__',
          label: `Update MirrorGram (v${version} -> v${updateNotice.latest_version})`,
          hint: 'Download, verify SHA-256 & update in-place',
        },
      ]
    : [];

  const hasGeminiKey =
    geminiStatus.state === 'connected' ||
    geminiStatus.state === 'configured' ||
    geminiStatus.state === 'error';

  if (hasGeminiKey) {
    return [
      ...topUpdateOption,
      {
        value: '__door_ai_assistant__',
        label: 'AI Assistant (Plain English)',
        hint: 'Tell MirrorGram what you want done; Gemini inspects state, clarifies & runs safely',
      },
      {
        value: '__door_manual__',
        label: 'Browse Commands (Manual)',
        hint: 'Open the full command domain menu (auth, channel, backup, download, ...)',
      },
      {
        value: '__door_ai_settings__',
        label: 'AI Settings & Tools (Gemini)',
        hint: 'setup, model picker, status, transcribe, digest, index & ask',
      },
      { value: '__exit__', label: 'Exit', hint: 'Close MirrorGram CLI' },
    ];
  }

  return [
    ...topUpdateOption,
    {
      value: '__door_manual__',
      label: 'Browse Commands (Manual)',
      hint: 'Works 100% offline with zero AI key required',
    },
    {
      value: '__door_ai_setup__',
      label: 'AI Assistant (Set up Gemini key)',
      hint: 'Connect your free Gemini API key, then launch plain-English Assistant mode',
    },
    { value: '__exit__', label: 'Exit', hint: 'Close MirrorGram CLI' },
  ];
}

export function buildLauncherDomainOptions(
  version: string,
  updateNotice: { update_available: boolean; latest_version: string } | null,
  options: { includeBack?: boolean } = {}
): LauncherOptionItem[] {
  const topUpdateOption: LauncherOptionItem[] = updateNotice?.update_available
    ? [
        {
          value: '__self_update__',
          label: `Update MirrorGram (v${version} -> v${updateNotice.latest_version})`,
          hint: 'Download, verify SHA-256 & update in-place',
        },
      ]
    : [];

  const navTail: LauncherOptionItem[] = options.includeBack
    ? [{ value: '__back__', label: 'Back', hint: 'Return to main menu' }]
    : [{ value: '__exit__', label: 'Exit', hint: 'Close MirrorGram CLI' }];

  return [
    ...topUpdateOption,
    ...INTERACTIVE_DOMAINS.map((d) => ({
      value: d.name,
      label: d.name.padEnd(10),
      hint: d.description,
    })),
    {
      value: '__update__',
      label: 'update'.padEnd(10),
      hint: 'Check for latest MirrorGram CLI release',
    },
    ...navTail,
  ];
}

async function runAiSubmenu(
  c: ReturnType<typeof createColorizer>
): Promise<string[] | null> {
  const aiBadge = formatGeminiHeaderBadge(getCachedGeminiStatus(), c);
  const sub = await p.select({
    message: `Choose a Gemini AI command — ${aiBadge}:`,
    options: [
      { value: 'setup', label: 'setup', hint: 'Connect Gemini API key & pick a live model' },
      { value: 'model', label: 'Change Gemini Model', hint: 'Switch live model (reuses saved key)' },
      { value: 'status', label: 'Check Gemini Status', hint: 'Test live connection & measure latency' },
      { value: 'digest', label: 'digest', hint: 'Summarize unread dialogs or a channel (--since 24h)' },
      { value: 'transcribe', label: 'transcribe', hint: 'Transcribe voice/audio notes via Gemini' },
      { value: 'index', label: 'index', hint: 'Index channel messages into local FTS5 archive' },
      { value: 'ask', label: 'ask', hint: 'Ask questions across indexed archive with citations' },
      { value: '__back__', label: 'Back', hint: 'Return to menu' },
    ],
  });
  if (p.isCancel(sub) || sub === '__back__') return null;
  if (sub === 'ask') {
    const q = await p.text({ message: 'Enter your archive question:' });
    if (p.isCancel(q) || !String(q || '').trim()) return null;
    return ['ai', 'ask', String(q).trim()];
  }
  return ['ai', String(sub)];
}

async function runParsedSubArgs(subArgs: string[], depth = 0): Promise<void> {
  const program = createCliProgram(['node', 'mirrorgram', ...subArgs]);
  try {
    await program.parseAsync(['node', 'mirrorgram', ...subArgs]);
  } catch (err) {
    if (err instanceof CliCancelledError) {
      p.log.warn(err.message);
      return;
    }
    const prereq = depth < 2 ? isMissingPrerequisiteError(err, subArgs.join(' ')) : null;
    if (prereq && process.stdin.isTTY && process.stdout.isTTY) {
      const prompt = buildPrerequisitePrompt(prereq);
      const choice = await p.select({
        message: prompt.title,
        options: [
          { value: 'run', label: prompt.options[0] },
          { value: 'cancel', label: prompt.options[2] },
        ],
      });
      if (!p.isCancel(choice) && choice === 'run') {
        await runParsedSubArgs(prompt.argv, depth + 1);
        const spec = DEFAULT_REMEDIATION[prereq.key];
        const retry = await p.confirm({
          message: `${spec.connectedLabel}! Continue to \`mirrorgram ${subArgs.join(' ')}\` now?`,
          initialValue: true,
        });
        if (!p.isCancel(retry) && retry) {
          await runParsedSubArgs(subArgs, depth + 1);
        }
      }
      return;
    }
    p.log.error(err instanceof Error ? err.message : String(err));
  }
}

async function runInteractiveLauncher(version: string): Promise<void> {
  const useColor = shouldUseColorFromArgv([]);
  const c = createColorizer(useColor);

  p.intro(c.bgCyanBlack(` MirrorGram CLI v${version} `));
  p.log.message(c.dim(`Crafted by ${CREATOR_NAME} · ${REPO_SHORT_URL}`));

  // Fast, local-only startup resume banner (zero network calls)
  try {
    const resumeHint = db.getResumableJobHint();
    if (resumeHint) {
      p.log.info(
        c.cyan(`↻ Interrupted: ${resumeHint.label} · resume via ${resumeHint.command || 'mirrorgram download run'}`)
      );
    }
  } catch {
    // Non-fatal
  }

  let updateNotice = await checkForCachedUpdate({ currentVersion: version }).catch(() => null);
  if (updateNotice?.update_available) {
    p.log.info(
      c.yellow(
        `Update available: v${updateNotice.latest_version} -> run "mirrorgram -u" to update`
      )
    );
  }

  let view: 'root' | 'manual' = 'root';

  while (true) {
    const cachedGemini = getCachedGeminiStatus();
    if (view === 'root') {
      p.log.message(formatGeminiHeaderBadge(cachedGemini, c));
      const door = await p.select({
        message: 'How would you like to use MirrorGram?',
        options: buildTwoDoorLauncherOptions(version, cachedGemini, updateNotice),
      });

      if (p.isCancel(door) || door === '__exit__') {
        p.outro(c.dim('Goodbye.'));
        return;
      }

      if (door === '__self_update__') {
        try {
          const outcome = await runInteractiveUpdateFlow({
            version,
            installImmediately: true,
            progress: { color: useColor },
            onStatus: (level, msg) => {
              if (level === 'success') p.log.success(c.green(msg));
              else if (level === 'error') p.log.error(msg);
              else p.log.info(c.cyan(msg));
            },
          });
          updateNotice = outcome.updateNotice
            ? {
                current_version: version,
                latest_version: outcome.updateNotice.latest_version,
                update_available: true,
                release_url: updateNotice?.release_url ?? null,
                from_cache: false,
              }
            : null;
          if (outcome.updated) {
            p.outro(c.green(`Restart MirrorGram to run v${outcome.latestVersion || 'latest'}.`));
            return;
          }
        } catch (err) {
          p.log.error(err instanceof Error ? err.message : String(err));
        }
        continue;
      }

      if (door === '__door_ai_assistant__') {
        await runParsedSubArgs(['agent']);
        if (consumeAgentManualRedirect()) {
          view = 'manual';
        }
        continue;
      }

      if (door === '__door_ai_settings__') {
        const aiArgs = await runAiSubmenu(c);
        if (aiArgs) await runParsedSubArgs(aiArgs);
        continue;
      }

      if (door === '__door_ai_setup__') {
        await runParsedSubArgs(['ai', 'setup']);
        const afterSetup = getCachedGeminiStatus();
        if (
          afterSetup.state === 'connected' ||
          afterSetup.state === 'configured'
        ) {
          const launchNow = await p.confirm({
            message: 'Gemini is connected! Launch AI Assistant mode now?',
            initialValue: true,
          });
          if (!p.isCancel(launchNow) && launchNow) {
            await runParsedSubArgs(['agent']);
            if (consumeAgentManualRedirect()) {
              view = 'manual';
            }
          }
        }
        continue;
      }

      if (door === '__door_manual__') {
        view = 'manual';
        continue;
      }
      continue;
    }

    const selectedDomain = await p.select({
      message: 'Select a command domain:',
      options: buildLauncherDomainOptions(version, updateNotice, { includeBack: true }),
    });

    if (p.isCancel(selectedDomain) || selectedDomain === '__back__') {
      view = 'root';
      continue;
    }

    if (selectedDomain === '__exit__') {
      p.outro(c.dim('Goodbye.'));
      return;
    }

    let subArgs: string[] | null = null;

    if (selectedDomain === '__self_update__' || selectedDomain === '__update__') {
      const installImmediately = selectedDomain === '__self_update__';
      try {
        const outcome = await runInteractiveUpdateFlow({
          version,
          installImmediately,
          progress: { color: useColor },
          onStatus: (level, msg) => {
            if (level === 'success') p.log.success(c.green(msg));
            else if (level === 'error') p.log.error(msg);
            else p.log.info(c.cyan(msg));
          },
          confirmInstall: async (check) => {
            const yes = await p.confirm({
              message: `Download, verify SHA-256, and install MirrorGram v${check.latest_version} now?`,
              initialValue: true,
            });
            return !p.isCancel(yes) && Boolean(yes);
          },
        });

        if (outcome.updateNotice) {
          updateNotice = {
            current_version: version,
            latest_version: outcome.updateNotice.latest_version,
            update_available: true,
            release_url: updateNotice?.release_url ?? null,
            from_cache: false,
          };
        } else {
          updateNotice = null;
        }

        if (outcome.updated) {
          p.outro(
            c.green(
              `Restart MirrorGram to run v${outcome.latestVersion || 'latest'}.`
            )
          );
          return;
        }
      } catch (err) {
        p.log.error(err instanceof Error ? err.message : String(err));
      }
      continue;
    } else if (selectedDomain === 'auth') {
      const sub = await p.select({
        message: 'Choose an auth command:',
        options: [
          { value: 'status', label: 'status', hint: 'Probe all saved Telegram accounts' },
          { value: 'login', label: 'login', hint: 'Sign in with phone OTP + 2FA' },
          { value: 'logout', label: 'logout', hint: 'Sign out and remove an account' },
          { value: 'vault', label: 'vault', hint: 'Inspect or encrypt/decrypt credential vault' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = sub === 'vault' ? ['auth', 'vault', '--status'] : ['auth', String(sub)];
    } else if (selectedDomain === 'channel') {
      const sub = await p.select({
        message: 'Choose a channel command:',
        options: [
          { value: 'list', label: 'list', hint: 'List saved channels, roles, and progress' },
          { value: 'import', label: 'import', hint: 'Import Telegram dialogs or register manually' },
          { value: 'create', label: 'create', hint: 'Auto-create backup channels & promote Co-Admins' },
          { value: 'permissions', label: 'permissions', hint: 'Audit Account × Channel permission matrix' },
          { value: 'repair', label: 'repair', hint: 'Repair channel entities or toggle SOURCE/DEST role' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['channel', String(sub)];
    } else if (selectedDomain === 'backup') {
      const sub = await p.select({
        message: 'Choose a backup command:',
        options: [
          { value: 'run', label: 'run', hint: 'Run adaptive native forward + protected relay' },
          { value: 'sync', label: 'sync', hint: 'Catch-up sync completed destination channels' },
          { value: 'audit', label: 'audit', hint: 'Verify cursors and resolve uncertain transfers' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['backup', String(sub)];
    } else if (selectedDomain === 'download') {
      const sub = await p.select({
        message: 'Choose a download mode:',
        options: [
          { value: 'pick', label: 'download --pick', hint: 'Point-and-pick start/end videos and target folder' },
          { value: 'run', label: 'download', hint: 'Interactive channel, media filter & template wizard' },
          { value: 'dry-run', label: 'download --dry-run', hint: 'Preview matching files and total size without downloading' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs =
        sub === 'pick'
          ? ['download', 'run', '--pick']
          : sub === 'dry-run'
            ? ['download', 'run', '--dry-run']
            : ['download', 'run'];
    } else if (selectedDomain === 'catalog') {
      const sub = await p.select({
        message: 'Choose a catalog command:',
        options: [
          { value: 'pdf', label: 'pdf', hint: 'Build A4 Pure Photo Book or Annotated Catalog PDF' },
          { value: 'list-channel', label: 'list-channel', hint: 'Build or update an Image List Channel' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['catalog', String(sub)];
    } else if (selectedDomain === 'rebrand') {
      const sub = await p.select({
        message: 'Choose a rebrand command:',
        options: [
          { value: 'config', label: 'config', hint: 'Edit swap rules, footer, and video cover' },
          { value: 'toggle', label: 'toggle', hint: 'Enable/disable rebrand engine or cover mode' },
          { value: 'preview', label: 'preview', hint: 'Test HTML caption rewriting & 1,024-char limit' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['rebrand', String(sub)];
    } else if (selectedDomain === 'export') {
      const sub = await p.select({
        message: 'Choose an export command:',
        options: [
          { value: 'html', label: 'export --format html', hint: 'Export self-contained dark-mode HTML viewer' },
          { value: 'json', label: 'export --format json', hint: 'Export structured JSON archive + SHA-256 hashes' },
          { value: 'md', label: 'export --format md', hint: 'Export chronological Markdown transcript' },
          { value: 'members', label: 'export members', hint: 'Export accessible group/channel member list' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs =
        sub === 'members' ? ['export', 'members'] : ['export', 'run', '--format', String(sub)];
    } else if (selectedDomain === 'watch') {
      const sub = await p.select({
        message: 'Choose a watch mode:',
        options: [
          { value: 'start', label: 'watch start', hint: 'Start real-time live mirror daemon' },
          { value: 'dry-run', label: 'watch --dry-run', hint: 'Validate source/destination watch config' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = sub === 'dry-run' ? ['watch', 'start', '--dry-run'] : ['watch', 'start'];
    } else if (selectedDomain === 'group') {
      const sub = await p.select({
        message: 'Choose a group command:',
        options: [
          { value: 'list', label: 'list', hint: 'List all saved contact groups' },
          { value: 'show', label: 'show', hint: 'Inspect contacts inside a group' },
          { value: 'create', label: 'create', hint: 'Create a new contact group' },
          { value: 'add', label: 'add', hint: 'Add contacts from Telegram DM dialogs' },
          { value: 'remove', label: 'remove', hint: 'Remove members or delete a group' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['group', String(sub)];
    } else if (selectedDomain === 'broadcast') {
      const sub = await p.select({
        message: 'Choose a broadcast command:',
        options: [
          { value: 'run', label: 'run', hint: 'Launch interactive DM broadcast wizard' },
          { value: 'history', label: 'history', hint: 'View past campaigns & delivery logs' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['broadcast', String(sub)];
    } else if (selectedDomain === 'inbox') {
      const sub = await p.select({
        message: 'Choose an inbox command:',
        options: [
          { value: 'unread:--interactive', label: 'unread (interactive)', hint: 'Triage unread chats, reply, or mark read' },
          { value: 'unread', label: 'unread', hint: 'List all unread dialogs cleanly' },
          { value: 'read', label: 'read', hint: 'Bulk mark channels, bots, groups, or DMs as read' },
          { value: 'mute', label: 'mute', hint: 'Mute/unmute inactive or specific chats' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      const [subName, subFlag] = String(sub).split(':');
      subArgs = subFlag ? ['inbox', subName, subFlag] : ['inbox', subName];
    } else if (selectedDomain === 'clean') {
      const sub = await p.select({
        message: 'Choose a clean command:',
        options: [
          { value: 'my-messages', label: 'my-messages', hint: 'Delete your own messages before a date or matching regex' },
          { value: 'service', label: 'service', hint: 'Remove join/leave/pin service notices in a group/channel' },
          { value: 'deleted-accounts', label: 'deleted-accounts', hint: 'Purge dead DMs with deleted Telegram accounts' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['clean', String(sub)];
    } else if (selectedDomain === 'schedule') {
      const sub = await p.select({
        message: 'Choose a schedule command:',
        options: [
          { value: 'add', label: 'add', hint: 'Schedule a server-side message or file (--at +2h)' },
          { value: 'list', label: 'list', hint: 'Inspect pending scheduled messages' },
          { value: 'remove', label: 'remove', hint: 'Cancel scheduled message IDs' },
          { value: 'note', label: 'note', hint: 'Push a quick note straight to Saved Messages (me)' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = ['schedule', String(sub)];
    } else if (selectedDomain === 'away') {
      const sub = await p.select({
        message: 'Choose an away mode:',
        options: [
          { value: 'start', label: 'away start', hint: 'Start cooldown-protected incoming DM auto-responder' },
          { value: 'dry-run', label: 'away --dry-run', hint: 'Validate away message, cooldown & filters safely' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      subArgs = sub === 'dry-run' ? ['away', 'start', '--dry-run'] : ['away', 'start'];
    } else if (selectedDomain === 'ai') {
      const aiArgs = await runAiSubmenu(c);
      if (!aiArgs) continue;
      subArgs = aiArgs;
    } else if (selectedDomain === 'launch') {
      const groupTarget = await p.text({
        message: 'Enter group @username, t.me link, ID, or saved title to preflight-check (blank to pick saved):',
      });
      if (p.isCancel(groupTarget)) continue;
      const trimmedTarget = String(groupTarget || '').trim();
      subArgs = trimmedTarget ? ['launch', 'check', '-c', trimmedTarget] : ['launch', 'check'];
    } else if (selectedDomain === 'audit') {
      const sub = await p.select({
        message: 'Choose an audit command:',
        options: [
          { value: 'db:--verify', label: 'db --verify', hint: 'Run SQLite PRAGMA integrity_check & stats' },
          { value: 'db:--backup', label: 'db --backup', hint: 'Create a safety snapshot in db_backups/' },
          { value: 'db:--recover', label: 'db --recover', hint: 'Snapshot and run REINDEX + VACUUM recovery' },
          { value: 'logs', label: 'logs', hint: 'Inspect recent redacted diagnostic logs' },
          { value: '__back__', label: 'Back', hint: 'Return to domain menu' },
        ],
      });
      if (p.isCancel(sub) || sub === '__back__') continue;
      const [subName, subFlag] = String(sub).split(':');
      subArgs = subFlag ? ['audit', subName, subFlag] : ['audit', subName];
    } else {
      subArgs = [String(selectedDomain)];
    }

    if (subArgs) {
      await runParsedSubArgs(subArgs);
    }
  }
}

function emitCachedInteractiveUpdateNotice(version: string, userArgs: string[]): void {
  if (!process.stdout.isTTY || !process.stderr.isTTY) return;
  const silentFlags = new Set(['--json', '-y', '--yes', '-u', '-U', '--update', '-v', '-V', '--version', '-h', '--help', 'update']);
  if (userArgs.some((arg) => silentFlags.has(arg))) return;

  const cached = readUpdateCache();
  if (!cached) return;
  if (Date.now() - cached.checked_at > UPDATE_CACHE_TTL_MS) return;

  try {
    if (compareSemver(version, cached.latest_version) < 0) {
      const c = createColorizer(shouldUseColorFromArgv(['node', 'mirrorgram', ...userArgs]));
      process.stderr.write(
        `${c.yellow(`Update available: v${cached.latest_version} -> run "mirrorgram -U" to update`)}\n`
      );
    }
  } catch {
    // Ignore invalid semver in cache
  }
}

/**
 * Maps lowercase `-u` to `-U` (`--update`) ONLY when used at the root CLI level
 * (before any subcommand token), so subcommands like `download -u <url>`,
 * `backup run -u <url>`, and `export -u <url>` keep their `-u, --url` flag intact.
 */
export function normalizeRootUpdateAlias(argv: string[]): string[] {
  const out = [...argv];
  for (let i = 2; i < out.length; i++) {
    const token = out[i];
    if (token === '--') break;
    if (token === '--config') {
      i++; // skip config path value
      continue;
    }
    if (token === '-u') {
      out[i] = '-U';
      continue;
    }
    if (token === '-V') {
      out[i] = '--version';
      continue;
    }
    if (!token.startsWith('-')) {
      // Hit subcommand / positional argument; stop rewriting so subcommand `-u/--url` is untouched
      break;
    }
  }
  return out;
}

let previewServerStarted = false;

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const version = readPackageVersion();
  const normalizedArgv = normalizeRootUpdateAlias(argv);
  const userArgs = normalizedArgv.slice(2);

  const previewArgs = parsePreviewServerArgs(userArgs);
  if (previewArgs) {
    previewServerStarted = true;
    startCliPreviewServer(version, previewArgs.port, previewArgs.host);
    return;
  }

  await runWindowsStartupSelfInstallCheck(userArgs);

  if (userArgs.length === 0) {
    await initializeCoreStorage();
    if (process.stdin.isTTY && process.stdout.isTTY) {
      await runInteractiveLauncher(version);
      return;
    }
    const config = loadMirrorGramConfig();
    const useColor = shouldUseColorFromArgv(normalizedArgv);
    const c = createColorizer(useColor);
    const domainList = ALL_DOMAINS.map(
      (d) => `  ${c.cyan(d.name.padEnd(10))} ${c.dim(d.description)}`
    ).join('\n');
    process.stdout.write(
      [
        formatBanner(version, useColor),
        '',
        domainList,
        '',
        `Workspace: ${config.dataDir}`,
        'Run `mirrorgram --help` for full CLI usage.',
        '',
      ].join('\n')
    );
    return;
  }

  emitCachedInteractiveUpdateNotice(version, userArgs);

  const program = createCliProgram(normalizedArgv);
  await program.parseAsync(normalizedArgv);
}

function isDirectExecution(): boolean {
  const bunMain = (import.meta as { main?: boolean }).main;
  if (typeof bunMain === 'boolean') {
    return bunMain;
  }
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const entryPath = fs.existsSync(entry) ? fs.realpathSync(entry) : path.resolve(entry);
    const selfFile = fileURLToPath(import.meta.url);
    const selfPath = fs.existsSync(selfFile) ? fs.realpathSync(selfFile) : path.resolve(selfFile);
    return entryPath === selfPath;
  } catch {
    return false;
  }
}

function installGracefulShutdownHandlers(): void {
  const handleSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    // Allow active command-level handlers (e.g. watch/backup/download) to run their own graceful shutdown first
    if (process.listenerCount(signal) > 1) {
      return;
    }
    closeCoreStorage();
    if (process.stderr.isTTY) {
      process.stderr.write('\n');
    }
    process.exit(0);
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('exit', () => {
    closeCoreStorage();
  });
}

if (isDirectExecution()) {
  installGracefulShutdownHandlers();
  runCli(process.argv)
    .then(() => {
      closeCoreStorage();
      if (!previewServerStarted) {
        // Flush stdout before exiting so piped JSON output is never truncated,
        // and lingering GramJS sockets/timers can never hang one-shot CLI runs.
        const exitNow = () => process.exit(0);
        const timer = setTimeout(exitNow, 250);
        if (typeof timer.unref === 'function') timer.unref();
        try {
          process.stdout.write('', () => {
            clearTimeout(timer);
            exitNow();
          });
        } catch {
          clearTimeout(timer);
          exitNow();
        }
      }
    })
    .catch((err) => {
      closeCoreStorage();
      const wantsJson = process.argv.includes('--json');
      const useColor = shouldUseColorFromArgv(process.argv);
      const c = createColorizer(useColor && !wantsJson);

      if (err instanceof CliCancelledError) {
        if (wantsJson) {
          emitJson({ ok: false, cancelled: true, error: err.message });
        } else {
          process.stderr.write(`${c.yellow('Cancelled:')} ${err.message}\n`);
        }
        process.exit(0);
      }

      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof CliExitError ? err.exitCode : 1;
      const alreadyEmitted = err instanceof CliExitError && err.alreadyEmittedJson;
      if (wantsJson) {
        if (!alreadyEmitted) {
          emitJson({ ok: false, error: message, exit_code: code });
        }
      } else {
        process.stderr.write(`${c.red('Error:')} ${message}\n`);
      }
      process.exit(code);
    });
}
