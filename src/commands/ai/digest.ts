import type { Command } from 'commander';
import { Api } from 'telegram';
import { splitTelegramText } from '../../../server/rebrand.ts';
import {
  ensureConnected,
  resolveChannelForAccount,
} from '../../../server/telegramClient.ts';
import {
  callAiChat,
  estimateTokenCount,
  resolveAiConfig,
  type FetchLike,
  type ResolvedAiConfig,
} from '../../core/ai_client.ts';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  normalizeDialogItem,
  resolveCliActiveAccount,
  type DialogCategory,
  type RawDialogLike,
} from '../../core/qol.ts';
import { resolveOrPromptSavedChannel } from '../../core/resolver.ts';

interface AiDigestCmdOptions {
  source?: string;
  type?: string;
  since?: string;
  limit?: string;
  toSaved?: boolean;
  lang?: string;
  aiModel?: string;
  account?: string;
}

export interface DigestSourceMessage {
  chatId: string;
  chatTitle: string;
  msgId: number;
  dateIso: string;
  senderName: string;
  text: string;
}

export interface MapReduceDigestResult {
  summary: string;
  chunks: number;
  messagesCount: number;
  estimatedInputTokens: number;
  provider: string;
  model: string;
}

/**
 * Parses relative lookback strings (e.g. `12h`, `24h`, `7d`, `30m`) or ISO dates into Unix epoch seconds.
 */
export function parseSinceWindow(raw: string, nowMs = Date.now()): number {
  const s = String(raw || '').trim();
  const rel = s.match(/^(\d+)\s*([mhdw])$/i);
  if (rel) {
    const val = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === 'm'
        ? 60_000
        : unit === 'h'
          ? 3_600_000
          : unit === 'd'
            ? 86_400_000
            : 604_800_000;
    return Math.floor((nowMs - val * mult) / 1000);
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) {
    throw new CliExitError(
      `Invalid --since "${raw}". Use relative forms like 24h, 7d, 30m, or an ISO date (e.g. 2026-12-01).`,
      2
    );
  }
  return Math.floor(parsed / 1000);
}

export function chunkDigestMessages(
  messages: DigestSourceMessage[],
  maxChunkChars = 12_000
): string[] {
  const chunks: string[] = [];
  let buf: string[] = [];
  let curLen = 0;

  for (const m of messages) {
    const line = `[${m.chatTitle} #${m.msgId} | ${m.dateIso} | ${m.senderName}]: ${m.text.trim()}`;
    if (curLen + line.length + 1 > maxChunkChars && buf.length > 0) {
      chunks.push(buf.join('\n'));
      buf = [line];
      curLen = line.length;
    } else {
      buf.push(line);
      curLen += line.length + 1;
    }
  }
  if (buf.length > 0) {
    chunks.push(buf.join('\n'));
  }
  return chunks;
}

export async function summarizeMessagesMapReduce(params: {
  messages: DigestSourceMessage[];
  targetLanguage?: string;
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
  maxChunkChars?: number;
}): Promise<MapReduceDigestResult> {
  if (params.messages.length === 0) {
    const cfg = params.config ?? resolveAiConfig();
    return {
      summary: 'No messages matched the digest window.',
      chunks: 0,
      messagesCount: 0,
      estimatedInputTokens: 0,
      provider: cfg.chat.provider,
      model: cfg.chat.model,
    };
  }

  const chunks = chunkDigestMessages(params.messages, params.maxChunkChars ?? 12_000);
  const totalChars = chunks.reduce((acc, c) => acc + c.length, 0);
  const estimatedInputTokens = estimateTokenCount(chunks.join('\n'));
  const langInstruction = params.targetLanguage
    ? `Write the output strictly in ${params.targetLanguage}. `
    : '';

  if (chunks.length === 1) {
    const res = await callAiChat({
      config: params.config,
      fetchImpl: params.fetchImpl,
      taskType: 'digest',
      temperature: 0.2,
      maxTokens: 1200,
      messages: [
        {
          role: 'system',
          content:
            `${langInstruction}Summarize these Telegram messages concisely with sections: Key Highlights, Decisions & Action Items, Questions/Follow-ups, and Notable Links/IDs. Always cite [#msgId].`,
        },
        { role: 'user', content: chunks[0] },
      ],
    });
    return {
      summary: res.text,
      chunks: 1,
      messagesCount: params.messages.length,
      estimatedInputTokens: totalChars > 0 ? estimatedInputTokens : 0,
      provider: res.provider,
      model: res.model,
    };
  }

  // Map phase
  const partials: string[] = [];
  let lastProvider = params.config?.chat.provider || 'gemini';
  let lastModel = params.config?.chat.model || '';
  for (let i = 0; i < chunks.length; i++) {
    const res = await callAiChat({
      config: params.config,
      fetchImpl: params.fetchImpl,
      taskType: 'digest',
      temperature: 0.2,
      maxTokens: 700,
      messages: [
        {
          role: 'system',
          content:
            'Extract key facts, action items, decisions, and [#msgId] references from this Telegram batch in crisp bullet points.',
        },
        { role: 'user', content: `Batch ${i + 1}/${chunks.length}:\n${chunks[i]}` },
      ],
    });
    partials.push(`### Batch ${i + 1}\n${res.text}`);
    lastProvider = res.provider;
    lastModel = res.model;
  }

  // Reduce phase
  const finalRes = await callAiChat({
    config: params.config,
    fetchImpl: params.fetchImpl,
    taskType: 'digest',
    temperature: 0.2,
    maxTokens: 1400,
    messages: [
      {
        role: 'system',
        content:
          `${langInstruction}Synthesize these batch summaries into one unified executive brief with sections: Key Topics, Decisions & Action Items, Unanswered Questions, and Important [#msgId] References.`,
      },
      { role: 'user', content: partials.join('\n\n') },
    ],
  });

  return {
    summary: finalRes.text,
    chunks: chunks.length,
    messagesCount: params.messages.length,
    estimatedInputTokens,
    provider: finalRes.provider || lastProvider,
    model: finalRes.model || lastModel,
  };
}

export function registerAiDigestCommand(aiCmd: Command): void {
  aiCmd
    .command('digest')
    .description('Generate an executive brief of unread dialogs or a specific chat (--since 24h)')
    .option('-s, --source <channel>', 'Specific chat/channel to digest (ID, @username, t.me link, or title)')
    .option('--type <kind>', 'When digesting unread dialogs: dm, group, channel, bot, or all', 'all')
    .option('--since <window>', 'Lookback window (e.g. 24h, 7d, 30m, or YYYY-MM-DD)', '24h')
    .option('--limit <n>', 'Maximum messages to include', '150')
    .option('--to-saved', 'Send the generated brief into your Telegram Saved Messages (me)')
    .option('--lang <language>', 'Translate/output digest in a target language')
    .option('--ai-model <model>', 'Override Gemini model ID')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: AiDigestCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      const limit = Number(cmdOpts.limit || '150');
      if (!Number.isInteger(limit) || limit <= 0 || limit > 1000) {
        throw new CliExitError(`Invalid --limit "${cmdOpts.limit}". Expected 1..1000.`, 2);
      }

      const sinceEpoch = parseSinceWindow(cmdOpts.since || '24h');
      const typeNorm = String(cmdOpts.type || 'all').trim().toLowerCase();
      if (!['all', 'dm', 'group', 'channel', 'bot'].includes(typeNorm)) {
        throw new CliExitError(`Invalid --type "${cmdOpts.type}".`, 2);
      }

      await initializeCoreStorage();
      const aiConfig = resolveAiConfig({
        model: cmdOpts.aiModel,
        configPath: globalOpts.configPath,
        ignoreConfig: globalOpts.ignoreConfig,
      });

      if (globalOpts.dryRun) {
        let targetTitle = `Unread (${typeNorm})`;
        let archivedSample: DigestSourceMessage[] = [];
        if (cmdOpts.source) {
          const saved = await resolveOrPromptSavedChannel(cmdOpts.source, {
            message: 'Select channel for digest dry-run:',
            globalOpts,
          });
          targetTitle = saved.channel.title;
          archivedSample = db
            .getRecentAiArchiveMessages(String(saved.channel.channel_id), limit)
            .map((m) => ({
              chatId: m.chat_id,
              chatTitle: m.chat_title || targetTitle,
              msgId: m.msg_id,
              dateIso: m.date_iso,
              senderName: m.sender_name || targetTitle,
              text: m.text_content,
            }));
        }
        const chunks = chunkDigestMessages(archivedSample);
        const estimatedTokens = estimateTokenCount(chunks.join('\n'));
        const payload = {
          ok: true,
          dry_run: true,
          target: targetTitle,
          since_epoch: sinceEpoch,
          limit,
          ai_provider: aiConfig.chat.provider,
          ai_model: aiConfig.chat.model,
          cached_archive_messages: archivedSample.length,
          estimated_chunks: chunks.length,
          estimated_input_tokens: estimatedTokens,
          to_saved: Boolean(cmdOpts.toSaved),
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Digest plan for "${targetTitle}" (since ${new Date(
              sinceEpoch * 1000
            ).toISOString()}) via ${aiConfig.chat.provider} (${aiConfig.chat.model}) | ~${estimatedTokens} estimated tokens from ${archivedSample.length} cached message(s).`
          );
        }
        return;
      }

      const activeAccount = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account to read messages for digest:'
      );
      const { client } = await withSpinner(
        'Connecting to Telegram for digest...',
        () => connectAccountClient(activeAccount),
        { json: globalOpts.json, color: globalOpts.color }
      );
      const collected: DigestSourceMessage[] = [];

      try {
        await ensureConnected(client);

        if (cmdOpts.source) {
          const saved = await resolveOrPromptSavedChannel(cmdOpts.source, {
            message: 'Select channel or chat to digest:',
            globalOpts,
          });
          const savedChannelRow = db.getChannel(
            Number(saved.channel.channel_id),
            saved.channel.channel_type
          );
          const peer = savedChannelRow
            ? (await resolveChannelForAccount(client, activeAccount, savedChannelRow)).peer
            : await client.getEntity(saved.channel.channel_id);

          for await (const msg of client.iterMessages(peer as never, { limit })) {
            if (!(msg instanceof Api.Message)) continue;
            if (typeof msg.date === 'number' && msg.date < sinceEpoch) break;

            const cachedTr = db.getAiTranscript(String(saved.channel.channel_id), msg.id);
            const rawText = [msg.message || '', cachedTr ? `[Voice Transcript]: ${cachedTr.transcript}` : '']
              .filter(Boolean)
              .join('\n')
              .trim();
            if (!rawText) continue;

            const senderEntity = msg.sender as
              | { firstName?: string; lastName?: string; title?: string; username?: string }
              | undefined;
            const senderName =
              [senderEntity?.firstName, senderEntity?.lastName].filter(Boolean).join(' ') ||
              senderEntity?.title ||
              (senderEntity?.username ? `@${senderEntity.username}` : '') ||
              saved.channel.title;

            collected.push({
              chatId: String(saved.channel.channel_id),
              chatTitle: saved.channel.title,
              msgId: msg.id,
              dateIso: msg.date
                ? new Date(msg.date * 1000).toISOString()
                : new Date().toISOString(),
              senderName,
              text: rawText,
            });
          }
          collected.reverse();
        } else {
          const rawDialogs = (await client.getDialogs({ limit: 250 })) as unknown as RawDialogLike[];
          const unreadDialogs = rawDialogs
            .map((d) => normalizeDialogItem(d))
            .filter((d): d is NonNullable<typeof d> => d !== null)
            .filter((d) => d.unreadCount > 0)
            .filter((d) => (typeNorm === 'all' ? true : d.type === (typeNorm as DialogCategory)))
            .slice(0, 15);

          for (const d of unreadDialogs) {
            if (collected.length >= limit) break;
            const perChatTake = Math.min(25, d.unreadCount + 2, limit - collected.length);
            for await (const msg of client.iterMessages(d.inputEntity as never, {
              limit: perChatTake,
            })) {
              if (!(msg instanceof Api.Message)) continue;
              if (typeof msg.date === 'number' && msg.date < sinceEpoch) break;
              const cachedTr = db.getAiTranscript(d.id, msg.id);
              const rawText = [msg.message || '', cachedTr ? `[Voice Transcript]: ${cachedTr.transcript}` : '']
                .filter(Boolean)
                .join('\n')
                .trim();
              if (!rawText) continue;
              collected.push({
                chatId: d.id,
                chatTitle: d.title,
                msgId: msg.id,
                dateIso: msg.date
                  ? new Date(msg.date * 1000).toISOString()
                  : new Date().toISOString(),
                senderName: d.title,
                text: rawText,
              });
            }
          }
        }

        const result = await summarizeMessagesMapReduce({
          messages: collected,
          targetLanguage: cmdOpts.lang,
          config: aiConfig,
        });

        if (cmdOpts.toSaved && result.messagesCount > 0) {
          const header = `MirrorGram AI Digest (${result.messagesCount} msgs | ${result.provider}/${result.model}):\n\n`;
          for (const chunk of splitTelegramText(header + result.summary, 4096)) {
            await client.sendMessage('me', { message: chunk });
          }
          writeLog(globalOpts, 'success', 'Sent digest to Telegram Saved Messages.');
        }

        if (globalOpts.json) {
          emitJson({ ok: true, ...result });
          return;
        }

        process.stdout.write(
          `\n${c.bold(c.cyan('MirrorGram AI Digest'))} ${c.dim(
            `(${result.messagesCount} msgs, ${result.chunks} chunk(s), ~${result.estimatedInputTokens} tokens, ${result.provider}/${result.model})`
          )}\n\n${result.summary}\n`
        );
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
