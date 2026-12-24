import type { Command } from 'commander';
import { Api } from 'telegram';
import { rawChannelIdFromMarked } from '../../../server/db.ts';
import {
  ensureConnected,
  resolveChannelForAccount,
} from '../../../server/telegramClient.ts';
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
import { resolveCliActiveAccount } from '../../core/qol.ts';
import { resolveOrPromptSavedChannel } from '../../core/resolver.ts';
import type { AiArchiveMessageDTO } from '../../types.ts';
import { parseMessageRange } from '../backup/run.ts';
import { registerAiAskCommand } from './ask.ts';
import { registerAiDigestCommand } from './digest.ts';
import { registerAiModelCommand } from './model.ts';
import { registerAiSetupCommand } from './setup.ts';
import { registerAiStatusCommand } from './status.ts';
import { registerAiTranscribeCommand } from './transcribe.ts';

interface AiIndexCmdOptions {
  source?: string;
  range?: string;
  limit?: string;
  account?: string;
}

export function buildMessageLink(
  chatId: string,
  msgId: number,
  chatUsername?: string | null
): string | null {
  const cleanUser = chatUsername ? chatUsername.replace(/^@/, '').trim() : '';
  if (cleanUser) {
    return `https://t.me/${cleanUser}/${msgId}`;
  }
  const num = Number(chatId);
  if (Number.isSafeInteger(num) && num < -1_000_000_000_000) {
    const rawId = rawChannelIdFromMarked(num).toString();
    return `https://t.me/c/${rawId}/${msgId}`;
  }
  return null;
}

export function extractArchiveMessageFromTelegram(
  msg: Api.Message,
  chatId: string,
  chatTitle: string,
  chatUsername?: string | null
): AiArchiveMessageDTO | null {
  const cachedTr = db.getAiTranscript(chatId, msg.id);
  const textParts = [
    msg.message ? String(msg.message).trim() : '',
    cachedTr ? `[Voice Transcript]: ${cachedTr.transcript}` : '',
  ].filter(Boolean);

  if (textParts.length === 0) return null;

  const senderEntity = msg.sender as
    | { firstName?: string; lastName?: string; title?: string; username?: string }
    | undefined;
  const senderName =
    [senderEntity?.firstName, senderEntity?.lastName].filter(Boolean).join(' ') ||
    senderEntity?.title ||
    (senderEntity?.username ? `@${senderEntity.username}` : '') ||
    chatTitle;

  const mediaType = msg.photo
    ? 'photo'
    : msg.document instanceof Api.Document
      ? msg.document.mimeType || 'document'
      : null;

  return {
    chat_id: chatId,
    chat_title: chatTitle,
    msg_id: msg.id,
    date_iso: msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString(),
    sender_name: senderName,
    text_content: textParts.join('\n'),
    media_type: mediaType,
    link: buildMessageLink(chatId, msg.id, chatUsername),
  };
}

export function registerAiIndexCommand(aiCmd: Command): void {
  aiCmd
    .command('index')
    .description('Index Telegram messages & cached voice transcripts into local SQLite FTS5 search storage')
    .option('-s, --source <channel>', 'Source channel or chat to index (ID, @username, t.me link, or title)')
    .option('--range <start-end>', 'Inclusive message ID range to index')
    .option('--limit <n>', 'Maximum messages to fetch & index', '500')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: AiIndexCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      const limit = Number(cmdOpts.limit || '500');
      if (!Number.isInteger(limit) || limit <= 0 || limit > 5000) {
        throw new CliExitError(`Invalid --limit "${cmdOpts.limit}". Expected 1..5000.`, 2);
      }
      const range = cmdOpts.range ? parseMessageRange(cmdOpts.range) : null;

      await initializeCoreStorage();

      const saved = await resolveOrPromptSavedChannel(cmdOpts.source, {
        message: 'Select a saved channel to index for `mirrorgram ai ask`:',
        globalOpts,
      });

      if (globalOpts.dryRun) {
        const stats = db.getAiArchiveStats(String(saved.channel.channel_id));
        const payload = {
          ok: true,
          dry_run: true,
          chat_id: String(saved.channel.channel_id),
          chat_title: saved.channel.title,
          range,
          limit,
          already_indexed: stats.indexed_messages,
          fts5_enabled: stats.fts5_enabled,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would index up to ${limit} messages from "${saved.channel.title}" (currently indexed: ${stats.indexed_messages}, FTS5: ${stats.fts5_enabled}).`
          );
        }
        return;
      }

      const activeAccount = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account to read messages for indexing:'
      );
      const { client } = await withSpinner(
        'Connecting to Telegram...',
        () => connectAccountClient(activeAccount),
        { json: globalOpts.json, color: globalOpts.color }
      );

      try {
        await ensureConnected(client);
        const savedChannelRow = db.getChannel(
          Number(saved.channel.channel_id),
          saved.channel.channel_type
        );
        const peer = savedChannelRow
          ? (await resolveChannelForAccount(client, activeAccount, savedChannelRow)).peer
          : await client.getEntity(saved.channel.channel_id);

        const chatId = String(saved.channel.channel_id);
        const chatTitle = saved.channel.title;
        const chatUsername = saved.channel.username;
        const batch: AiArchiveMessageDTO[] = [];

        await withSpinner(
          `Indexing messages from "${chatTitle}"...`,
          async (update) => {
            for await (const msg of client.iterMessages(peer as never, { limit })) {
              if (!(msg instanceof Api.Message)) continue;
              if (range && (msg.id < range.start || msg.id > range.end)) continue;
              const dto = extractArchiveMessageFromTelegram(msg, chatId, chatTitle, chatUsername);
              if (dto) batch.push(dto);
              if (batch.length > 0 && batch.length % 25 === 0) {
                update(`Indexing "${chatTitle}" (${batch.length} messages)...`);
              }
            }
            update(`Indexed ${batch.length} message(s) from "${chatTitle}"`);
          },
          { json: globalOpts.json, color: globalOpts.color }
        );

        const indexedCount = db.upsertAiArchiveMessages(batch);
        const stats = db.getAiArchiveStats(chatId);

        if (globalOpts.json) {
          emitJson({
            ok: true,
            chat_id: chatId,
            chat_title: chatTitle,
            indexed_count: indexedCount,
            total_in_chat: stats.indexed_messages,
            fts5_enabled: stats.fts5_enabled,
          });
          return;
        }

        writeLog(
          globalOpts,
          'success',
          `Indexed ${indexedCount} message(s) from ${c.bold(chatTitle)} (chat total: ${
            stats.indexed_messages
          }, FTS5: ${stats.fts5_enabled ? 'enabled' : 'keyword fallback'}).`
        );
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}

export function registerAiCommands(program: Command): void {
  const aiCmd = program
    .command('ai')
    .description(
      'Optional Gemini AI workflows: setup, model picker, status, audio transcription, digests, index & cited Q&A'
    );

  registerAiSetupCommand(aiCmd);
  registerAiModelCommand(aiCmd);
  registerAiStatusCommand(aiCmd);
  registerAiTranscribeCommand(aiCmd);
  registerAiDigestCommand(aiCmd);
  registerAiIndexCommand(aiCmd);
  registerAiAskCommand(aiCmd);
}
