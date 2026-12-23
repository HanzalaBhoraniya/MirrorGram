import * as p from '@clack/prompts';
import type { Command } from 'commander';
import readline from 'readline';
import { Api, type TelegramClient } from 'telegram';
import { accountDisplayName, findWorkingAccountForChannel } from '../../../server/telegramClient.ts';
import { resolveAiConfig, type ResolvedAiConfig } from '../../core/ai_client.ts';
import {
  DEFAULT_MAX_AGENT_TURNS,
  runAgentErrorRecovery,
  runAgentLoop,
  type AgentReadOnlyTools,
  type AskUserDecision,
  type ConfirmPlanDecision,
} from '../../core/agent_loop.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  buildDownloadPreflight,
  compactVideoSummary,
  extractVideoDurationSec,
  formatPreflightCard,
  inspectFolderAccess,
  normalizeRangeEndpoints,
  parseMessageEndpoint,
  type DownloadPreflightResult,
  type PreflightItem,
} from '../../core/download_preflight.ts';
import { extractFilterableFromTelegramMessage } from '../../core/filters.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
  type GlobalCliOptions,
} from '../../core/output.ts';
import { resolveChannelTarget } from '../../core/resolver.ts';
import { runDownloadWithOptions } from '../download/run.ts';

export interface AgentCmdOptions {
  maxTurns?: string;
  provider?: string;
  model?: string;
}

const CUSTOM_OPTION_VALUE = '__mg_custom__';

function parseMaxTurns(raw: string | undefined): number {
  if (!raw || !raw.trim()) return DEFAULT_MAX_AGENT_TURNS;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new CliExitError('--max-turns must be an integer between 1 and 20.', 2);
  }
  return n;
}

function isLikelyDownloadRequest(text: string): boolean {
  return /\b(download|save|fetch|grab|video|videos|range|folder|dir|mp4|mkv)\b/i.test(text);
}

async function promptStdinLine(question: string): Promise<string | null> {
  if (!process.stdin.readable) return null;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  return await new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(val);
    };
    rl.on('close', () => finish(null));
    rl.question(question, (answer) => finish(answer));
  });
}

async function askUserInteractive(
  decision: AskUserDecision,
  globalOpts: GlobalCliOptions
): Promise<string | null> {
  if (globalOpts.json) return null;

  if (canPromptInteractively(globalOpts)) {
    if (decision.options.length > 0) {
      const options = decision.options.map((opt) => ({ value: opt, label: opt }));
      if (decision.allow_custom) {
        options.push({ value: CUSTOM_OPTION_VALUE, label: 'Type something else...' });
      }
      const chosen = await p.select({
        message: decision.question,
        options,
      });
      if (p.isCancel(chosen)) return null;
      if (chosen === CUSTOM_OPTION_VALUE) {
        const custom = await p.text({
          message: 'Your answer:',
          placeholder: 'Type your response...',
        });
        if (p.isCancel(custom)) return null;
        return String(custom || '').trim() || null;
      }
      return String(chosen);
    }

    const free = await p.text({
      message: decision.question,
      placeholder: 'Type your response...',
    });
    if (p.isCancel(free)) return null;
    return String(free || '').trim() || null;
  }

  // Plain stdin fallback when running piped/non-clack interactive mode (unless --yes)
  if (globalOpts.yes) return null;

  process.stderr.write(`\n${decision.question}\n`);
  decision.options.forEach((opt, i) => {
    process.stderr.write(`  ${i + 1}) ${opt}\n`);
  });
  if (decision.allow_custom) {
    process.stderr.write('  (or type a custom reply)\n');
  }
  const raw = await promptStdinLine('> ');
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (Number.isInteger(num) && num >= 1 && num <= decision.options.length) {
    return decision.options[num - 1];
  }
  return trimmed;
}

function createReadOnlyAgentTools(
  pool: Map<string, TelegramClient>,
  onPreflightCaptured: (preflight: DownloadPreflightResult) => void
): AgentReadOnlyTools {
  return {
    async list_channels(args) {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const role = args.role === 'source' || args.role === 'dest' ? args.role : undefined;
      let list = db.listChannelsDTO();
      if (role) {
        const mappedRole = role === 'dest' ? 'destination' : 'source';
        list = list.filter((ch) => ch.channel_type === mappedRole);
      }
      if (query) {
        list = list.filter(
          (ch) =>
            ch.title.toLowerCase().includes(query) ||
            String(ch.channel_id).includes(query) ||
            (ch.username || '').toLowerCase().includes(query)
        );
      }
      return {
        count: list.length,
        channels: list.slice(0, 40).map((ch) => ({
          id: String(ch.channel_id),
          title: ch.title,
          username: ch.username ? `@${ch.username.replace(/^@+/, '')}` : null,
          role: ch.channel_type,
        })),
      };
    },

    async list_saved_accounts() {
      const accounts = db.listAccountsRaw();
      return {
        count: accounts.length,
        accounts: accounts.map((a) => ({
          display_name: accountDisplayName(a),
          username: a.username ? `@${a.username.replace(/^@+/, '')}` : null,
          status: a.account_status || 'unknown',
          locked: Boolean(a.decryption_error),
        })),
      };
    },

    async inspect_folder(args) {
      const dir = typeof args.dir === 'string' ? args.dir.trim() : '.';
      return inspectFolderAccess(dir);
    },

    async search_channel_videos(args) {
      const channelQuery = typeof args.channel === 'string' ? args.channel.trim() : '';
      if (!channelQuery) {
        return { error: true, message: 'Missing required "channel" argument.' };
      }
      const keyword = typeof args.keyword === 'string' ? args.keyword.trim().toLowerCase() : '';
      const limitRaw = typeof args.limit === 'number' ? args.limit : 25;
      const limit = Math.max(1, Math.min(50, Math.trunc(limitRaw)));

      const res = resolveChannelTarget(channelQuery);
      if (res.ambiguous) {
        return {
          ambiguous: true,
          candidates: res.candidates.map((c) => ({
            id: String(c.channel_id),
            title: c.title,
            username: c.username || null,
            role: c.channel_type,
          })),
        };
      }
      const locator = res.matched ? String(res.channel.channel_id) : res.externalLocator;
      if (!locator) {
        return { found: false, message: `No saved channel matching "${channelQuery}".` };
      }

      const reader = await findWorkingAccountForChannel(locator, {
        requireCanPost: false,
        pool,
        persist: false,
      });

      const matches: ReturnType<typeof compactVideoSummary>[] = [];
      let scanned = 0;
      for await (const msg of reader.client.iterMessages(reader.peer, {
        reverse: false,
        limit: 400,
      })) {
        if (!(msg instanceof Api.Message)) continue;
        scanned++;
        const meta = extractFilterableFromTelegramMessage(msg);
        if (meta.type !== 'video') continue;
        const durationSec = extractVideoDurationSec(msg);
        const item: PreflightItem = {
          id: msg.id,
          type: meta.type,
          sizeBytes: meta.sizeBytes,
          dateEpochSec: meta.dateEpochSec,
          filename: meta.filename,
          caption: meta.caption,
          durationSec,
        };
        if (keyword) {
          const hay = `${item.filename || ''} ${item.caption || ''}`.toLowerCase();
          if (!hay.includes(keyword)) continue;
        }
        matches.push(compactVideoSummary(item));
        if (matches.length >= limit) break;
      }

      matches.reverse();
      return {
        channel: {
          id: String(reader.channel.channel_id),
          title: reader.channel.title,
          username: reader.channel.username || null,
        },
        scanned,
        matched_count: matches.length,
        videos: matches,
      };
    },

    async inspect_range_preflight(args) {
      const channelQuery = typeof args.channel === 'string' ? args.channel.trim() : '';
      if (!channelQuery) {
        return { error: true, message: 'Missing required "channel" argument.' };
      }
      const targetDir =
        typeof args.dir === 'string' && args.dir.trim() ? args.dir.trim() : './Downloads';

      const res = resolveChannelTarget(channelQuery);
      if (res.ambiguous) {
        return {
          ambiguous: true,
          candidates: res.candidates.map((c) => ({
            id: String(c.channel_id),
            title: c.title,
            role: c.channel_type,
          })),
        };
      }
      const locator = res.matched ? String(res.channel.channel_id) : res.externalLocator;
      if (!locator) {
        return { found: false, message: `No saved channel matching "${channelQuery}".` };
      }

      let fromId: number | null = null;
      let toId: number | null = null;
      let wasReversed = false;

      try {
        if (args.from !== undefined && args.from !== null && String(args.from).trim()) {
          fromId = parseMessageEndpoint(String(args.from), 'from').id;
        }
        if (args.to !== undefined && args.to !== null && String(args.to).trim()) {
          toId = parseMessageEndpoint(String(args.to), 'to').id;
        }
      } catch (err) {
        return { error: true, message: err instanceof Error ? err.message : String(err) };
      }

      if (fromId !== null && toId !== null) {
        const norm = normalizeRangeEndpoints(fromId, toId);
        wasReversed = norm.wasReversed;
        fromId = norm.startId;
        toId = norm.endId;
      }

      const reader = await findWorkingAccountForChannel(locator, {
        requireCanPost: false,
        pool,
        persist: false,
      });

      const items: PreflightItem[] = [];
      const offsetId = fromId !== null ? Math.max(0, fromId - 1) : 0;
      let scanned = 0;
      for await (const msg of reader.client.iterMessages(reader.peer, {
        offsetId,
        reverse: true,
        limit: 500,
      })) {
        if (!(msg instanceof Api.Message)) continue;
        scanned++;
        if (fromId !== null && msg.id < fromId) continue;
        if (toId !== null && msg.id > toId) break;
        const meta = extractFilterableFromTelegramMessage(msg);
        items.push({
          id: msg.id,
          type: meta.type,
          sizeBytes: meta.sizeBytes,
          dateEpochSec: meta.dateEpochSec,
          filename: meta.filename,
          caption: meta.caption,
          durationSec: meta.type === 'video' ? extractVideoDurationSec(msg) : null,
        });
      }

      const preflight = buildDownloadPreflight({
        channel: {
          id: String(reader.channel.channel_id),
          title: reader.channel.title,
          username: reader.channel.username || null,
          accessible: true,
        },
        fromId,
        toId,
        wasReversed,
        items,
        targetDir,
        videosOnlyEstimate: Boolean(args.videos_only),
      });

      onPreflightCaptured(preflight);
      return {
        ...preflight,
        scanned,
      };
    },
  };
}

function buildMissingKeyMessage(): string {
  return 'No BYOK AI provider is configured yet. Run `mirrorgram ai setup` (Gemini, Groq, OpenRouter, Ollama, or custom OpenAI-compatible) to enable Smart Employee Mode.';
}

export async function executeAgentAction(
  requestParts: string[] | undefined,
  cmdOpts: AgentCmdOptions,
  command: Command
): Promise<void> {
  const globalOpts = resolveGlobalOptions(command);
  const c = createColorizer(globalOpts.color);
  const interactive = canPromptInteractively(globalOpts);
  const maxTurns = parseMaxTurns(cmdOpts.maxTurns);

  await initializeCoreStorage();

  let userRequest = (requestParts || []).join(' ').trim();
  const aiConfig: ResolvedAiConfig = resolveAiConfig({
    provider: cmdOpts.provider,
    model: cmdOpts.model,
    configPath: globalOpts.configPath,
    ignoreConfig: globalOpts.ignoreConfig,
  });

  if (!aiConfig.configured) {
    const note = buildMissingKeyMessage();
    if (globalOpts.json) {
      emitJson({
        ok: false,
        ai_configured: false,
        fallback: 'download --pick',
        message: note,
      });
      return;
    }

    writeLog(globalOpts, 'warn', note);
    if (interactive && (!userRequest || isLikelyDownloadRequest(userRequest))) {
      const launchPick = await p.confirm({
        message: 'Launch the no-AI interactive video picker (`mirrorgram download --pick`) instead?',
        initialValue: true,
      });
      if (!p.isCancel(launchPick) && launchPick) {
        await runDownloadWithOptions({ pick: true }, globalOpts);
        return;
      }
    } else {
      writeLog(
        globalOpts,
        'info',
        `Tip: For video downloads without AI, run ${c.cyan('mirrorgram download --pick')}.`
      );
    }
    return;
  }

  if (!userRequest) {
    if (!interactive) {
      throw new CliExitError(
        'Provide a natural-language request, e.g. `mirrorgram do "download videos from Course Vault into ./videos"`.',
        2
      );
    }
    const typed = await p.text({
      message: 'What would you like MirrorGram to do?',
      placeholder: 'e.g. download videos from "Course Vault" from #10 to #35 into ./lectures',
    });
    if (p.isCancel(typed) || !String(typed || '').trim()) {
      throw new CliCancelledError('Smart Employee Mode cancelled.');
    }
    userRequest = String(typed).trim();
  }

  if (!globalOpts.json) {
    writeLog(
      globalOpts,
      'info',
      `Smart Employee (${c.cyan(`${aiConfig.chat.provider}/${aiConfig.chat.model}`)}) inspecting your request...`
    );
  }

  const pool = new Map<string, TelegramClient>();
  let lastPreflight: DownloadPreflightResult | null = null;

  try {
    const tools = createReadOnlyAgentTools(pool, (pf) => {
      lastPreflight = pf;
    });

    const result = await runAgentLoop({
      userRequest,
      config: aiConfig,
      tools,
      maxTurns,
      dryRun: globalOpts.dryRun,
      onThought: (summary, tool) => {
        writeLog(globalOpts, 'info', `${c.dim(`[${tool}]`)} ${summary}`);
      },
      askUser: async (decision) => askUserInteractive(decision, globalOpts),
      confirmPlan: async (plan: ConfirmPlanDecision) => {
        if (!globalOpts.json) {
          process.stdout.write('\n');
          if (lastPreflight && plan.action === 'download_range') {
            process.stdout.write(
              `${formatPreflightCard(lastPreflight, c, {
                summary: plan.summary,
                equivalentCommand: plan.equivalent_command,
              })}\n`
            );
          } else {
            process.stdout.write(`${c.bold('Proposed Plan')}\n`);
            process.stdout.write(`  Summary : ${plan.summary}\n`);
            if (plan.warnings.length > 0) {
              process.stdout.write(`  ${c.yellow('Warnings:')}\n`);
              for (const w of plan.warnings) {
                process.stdout.write(`    - ${c.yellow(w)}\n`);
              }
            }
            process.stdout.write(`  Command : ${c.dim(plan.equivalent_command)}\n`);
          }
          process.stdout.write('\n');
        }

        if (globalOpts.yes) return true;
        if (!interactive) return false;

        const ok = await p.confirm({
          message: 'Proceed with this plan?',
          initialValue: true,
        });
        if (p.isCancel(ok)) return false;
        return Boolean(ok);
      },
    });

    if (result.status === 'dry_run_plan' && result.plan) {
      if (globalOpts.json) {
        emitJson({
          ok: true,
          dry_run: true,
          status: result.status,
          turns_used: result.turnsUsed,
          tool_calls_made: result.toolCallsMade,
          plan: result.plan,
          preflight: lastPreflight,
        });
      } else {
        if (lastPreflight && result.plan.action === 'download_range') {
          process.stdout.write(
            `\n${formatPreflightCard(lastPreflight, c, {
              summary: result.plan.summary,
              equivalentCommand: result.plan.equivalent_command,
            })}\n\n`
          );
        } else {
          process.stdout.write(`\n${c.bold('[dry-run] Proposed Plan')}\n`);
          process.stdout.write(`  Summary : ${result.plan.summary}\n`);
          process.stdout.write(`  Command : ${c.dim(result.plan.equivalent_command)}\n\n`);
        }
        writeLog(globalOpts, 'success', '[dry-run] Plan prepared; no downloads or mutations executed.');
      }
      return;
    }

    if (result.status !== 'confirmed' || !result.plan) {
      if (globalOpts.json) {
        emitJson({
          ok: result.status === 'cancelled' || result.status === 'aborted',
          status: result.status,
          reason: result.reason,
          turns_used: result.turnsUsed,
          tool_calls_made: result.toolCallsMade,
        });
      } else if (result.status === 'cancelled' || result.status === 'aborted') {
        writeLog(globalOpts, 'warn', result.reason || 'Operation cancelled.');
      } else {
        throw new CliExitError(result.reason || 'Smart Employee could not complete a plan.');
      }
      return;
    }

    // Execute confirmed plan via MirrorGram's existing deterministic handlers
    const plan = result.plan;
    if (plan.action === 'download_range') {
      const params = plan.params;
      const runOpts = {
        source: typeof params.channel === 'string' ? params.channel : undefined,
        from: params.from !== undefined ? String(params.from) : undefined,
        to: params.to !== undefined ? String(params.to) : undefined,
        dir: typeof params.dir === 'string' ? params.dir : undefined,
        types: typeof params.types === 'string' ? params.types : undefined,
        threads: params.threads !== undefined ? String(params.threads) : undefined,
        accounts: typeof params.accounts === 'string' ? params.accounts : undefined,
      };

      const execGlobalOpts: GlobalCliOptions = { ...globalOpts, yes: true };

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await runDownloadWithOptions(runOpts, execGlobalOpts);
          return;
        } catch (err) {
          if (err instanceof CliCancelledError) throw err;
          if (!interactive || globalOpts.json || attempt >= 1) {
            throw err;
          }
          const recovery = await runAgentErrorRecovery({
            err,
            stateSummary: {
              action: plan.action,
              channel: runOpts.source,
              from: runOpts.from,
              to: runOpts.to,
              dir: runOpts.dir,
            },
            config: aiConfig,
          });
          if (recovery.decision.type === 'abort') {
            writeLog(globalOpts, 'warn', recovery.decision.reason);
            return;
          }
          const choice = await askUserInteractive(recovery.decision, globalOpts);
          if (!choice || /\b(stop|cancel|exit|abort|quit)\b/i.test(choice)) {
            writeLog(globalOpts, 'warn', 'Stopped safely. Any completed .part blocks are preserved.');
            return;
          }
          if (/\bfolder|dir\b/i.test(choice) && !/^(retry|wait)/i.test(choice)) {
            const newDir = await p.text({
              message: 'Enter new destination folder:',
              initialValue: runOpts.dir || './Downloads',
            });
            if (p.isCancel(newDir) || !String(newDir || '').trim()) {
              writeLog(globalOpts, 'warn', 'Stopped safely.');
              return;
            }
            runOpts.dir = String(newDir).trim();
          }
          writeLog(globalOpts, 'info', 'Retrying with updated recovery settings...');
        }
      }
      return;
    }

    if (plan.action === 'backup_run') {
      const { createCliProgram } = await import('../../cli.ts');
      const args = ['backup', 'run'];
      if (typeof plan.params.source === 'string' && plan.params.source) {
        args.push('-s', plan.params.source);
      }
      if (typeof plan.params.dest === 'string' && plan.params.dest) {
        args.push('-d', plan.params.dest);
      }
      if (typeof plan.params.range === 'string' && plan.params.range) {
        args.push('--range', plan.params.range);
      }
      if (plan.params.relay_only === true) args.push('--relay-only');
      if (plan.params.rebrand === true) args.push('--rebrand');
      if (plan.params.sync_list === true) args.push('--sync-list');
      if (globalOpts.yes) args.push('--yes');
      if (globalOpts.json) args.push('--json');
      if (!globalOpts.color) args.push('--no-color');

      const subProgram = createCliProgram(['node', 'mirrorgram', ...args]);
      await subProgram.parseAsync(['node', 'mirrorgram', ...args]);
      return;
    }

    // For other_supported actions, show the exact equivalent command for safe user execution
    if (globalOpts.json) {
      emitJson({
        ok: true,
        status: 'confirmed',
        delegated: false,
        equivalent_command: plan.equivalent_command,
        plan,
      });
    } else {
      writeLog(
        globalOpts,
        'info',
        `Run the verified command directly: ${c.cyan(plan.equivalent_command)}`
      );
    }
  } finally {
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
  }
}
