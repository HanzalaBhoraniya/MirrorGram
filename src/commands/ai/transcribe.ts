import type { Command } from 'commander';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Api } from 'telegram';
import { TEMP_FOLDER } from '../../../server/paths.ts';
import { splitTelegramText } from '../../../server/rebrand.ts';
import {
  accountDisplayName,
  createTelegramClient,
  ensureConnected,
  forceDisconnectTelegramClient,
  resolveChannelForAccount,
} from '../../../server/telegramClient.ts';
import {
  DEFAULT_MAX_STT_UPLOAD_BYTES,
  resolveAiConfig,
  transcribeAudioFile,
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
import { resolveCliActiveAccount } from '../../core/qol.ts';
import { resolveOrPromptSavedChannel } from '../../core/resolver.ts';
import type { AiTranscriptDTO } from '../../types.ts';
import { parseMessageRange } from '../backup/run.ts';

interface AiTranscribeCmdOptions {
  source?: string;
  id?: string;
  range?: string;
  limit?: string;
  file?: string;
  language?: string;
  format?: string;
  saveToNotes?: boolean;
  force?: boolean;
  model?: string;
  account?: string;
}

export type TranscribeOutputFormat = 'text' | 'srt' | 'json';

function parseTranscribeFormat(raw?: string): TranscribeOutputFormat {
  const norm = String(raw || 'text').trim().toLowerCase();
  if (norm === 'text' || norm === 'txt') return 'text';
  if (norm === 'srt') return 'srt';
  if (norm === 'json') return 'json';
  throw new CliExitError(`Invalid --format "${raw}". Expected text, srt, or json.`, 2);
}

function formatSrtTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, totalSeconds);
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(
    secs
  ).padStart(2, '0')},${String(Math.min(999, ms)).padStart(3, '0')}`;
}

export function toSrtOutput(text: string, durationSec?: number | null): string {
  const trimmed = String(text || '').trim();
  if (/^\d+\s*\r?\n\d{2}:\d{2}:\d{2},\d{3}\s+-->/m.test(trimmed)) {
    return trimmed;
  }
  const endSec = durationSec && durationSec > 0 ? durationSec : 15;
  return `1\n00:00:00,000 --> ${formatSrtTimestamp(endSec)}\n${trimmed}`;
}

export function getVoiceAudioMetadata(msg: Api.Message): {
  isAudioOrVoice: boolean;
  sourceType: 'voice' | 'video_note' | 'audio';
  mimeType: string;
  ext: string;
  sizeBytes: number;
  durationSec: number | null;
} | null {
  if (!(msg.document instanceof Api.Document)) return null;
  const attrs = msg.document.attributes || [];
  const audioAttr = attrs.find((a) => a instanceof Api.DocumentAttributeAudio) as
    | (Api.DocumentAttributeAudio & { voice?: boolean; duration?: number })
    | undefined;
  const videoAttr = attrs.find((a) => a instanceof Api.DocumentAttributeVideo) as
    | (Api.DocumentAttributeVideo & { roundMessage?: boolean; duration?: number })
    | undefined;
  const filenameAttr = attrs.find((a) => a instanceof Api.DocumentAttributeFilename) as
    | Api.DocumentAttributeFilename
    | undefined;

  const isVoice = Boolean(audioAttr?.voice);
  const isVideoNote = Boolean(videoAttr?.roundMessage);
  const isAudio = Boolean(audioAttr && !isVoice) || Boolean(msg.document.mimeType?.startsWith('audio/'));

  if (!isVoice && !isVideoNote && !isAudio) return null;

  const sourceType = isVoice ? 'voice' : isVideoNote ? 'video_note' : 'audio';
  const mimeType = msg.document.mimeType || (isVideoNote ? 'video/mp4' : 'audio/ogg');
  const fromName = filenameAttr?.fileName ? path.extname(filenameAttr.fileName).replace(/^\./, '') : '';
  const fromMime = mimeType.split('/')[1]?.split(';')[0]?.replace(/[^a-zA-Z0-9]/g, '') || '';
  const ext = fromName || fromMime || (isVideoNote ? 'mp4' : 'ogg');
  const sizeBytes = Number(msg.document.size?.toString() || 0);
  const durationSec =
    typeof audioAttr?.duration === 'number'
      ? audioAttr.duration
      : typeof videoAttr?.duration === 'number'
        ? videoAttr.duration
        : null;

  return {
    isAudioOrVoice: true,
    sourceType,
    mimeType,
    ext,
    sizeBytes,
    durationSec,
  };
}

export function registerAiTranscribeCommand(aiCmd: Command): void {
  aiCmd
    .command('transcribe')
    .description('Transcribe Telegram voice notes, video notes, audio posts, or local audio files (cached locally)')
    .option('-s, --source <channel>', 'Source channel or chat (ID, @username, t.me link, or fuzzy title)')
    .option('--id <msg_id>', 'Specific Telegram message ID to transcribe')
    .option('--range <start-end>', 'Inclusive message ID range to scan for voice/audio posts')
    .option('--limit <n>', 'Maximum matching voice/audio messages to transcribe', '5')
    .option('-f, --file <path>', 'Transcribe a local audio/video file instead of fetching from Telegram')
    .option('--language <iso>', 'Optional ISO language hint (e.g. en, hi, es)')
    .option('--format <fmt>', 'Output format: text, srt, or json', 'text')
    .option('--save-to-notes', 'Send formatted transcripts to Saved Messages (me)')
    .option('--force', 'Bypass local ai_transcripts cache and re-transcribe')
    .option('--model <model>', 'Override Gemini model ID for this transcription')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: AiTranscribeCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);
      const format = parseTranscribeFormat(cmdOpts.format);

      await initializeCoreStorage();

      const aiConfig = resolveAiConfig({
        model: cmdOpts.model,
        configPath: globalOpts.configPath,
        ignoreConfig: globalOpts.ignoreConfig,
      });

      const limit = Number(cmdOpts.limit || '5');
      if (!Number.isInteger(limit) || limit <= 0 || limit > 100) {
        throw new CliExitError(`Invalid --limit "${cmdOpts.limit}". Expected 1..100.`, 2);
      }

      // 1. Local file transcription path (`-f <path>`)
      if (cmdOpts.file) {
        const localFile = path.resolve(cmdOpts.file);
        if (!fs.existsSync(localFile) || !fs.statSync(localFile).isFile()) {
          throw new CliExitError(`Audio file not found: ${localFile}`, 2);
        }
        const st = fs.statSync(localFile);
        const hashId =
          Number.parseInt(
            crypto.createHash('sha1').update(localFile).digest('hex').slice(0, 10),
            16
          ) || 1;
        const cached = !cmdOpts.force ? db.getAiTranscript('local', hashId) : null;

        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            mode: 'local_file',
            file: localFile,
            size_bytes: st.size,
            exceeds_inline_limit: st.size > DEFAULT_MAX_STT_UPLOAD_BYTES,
            provider: 'gemini',
            model: aiConfig.chat.model,
            cached: Boolean(cached),
          };
          if (globalOpts.json || format === 'json') emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would transcribe local file ${path.basename(localFile)} (${st.size} bytes) via Gemini (${aiConfig.chat.model}).`
            );
          }
          return;
        }

        let dto: AiTranscriptDTO;
        let fromCache = false;
        if (cached) {
          dto = cached;
          fromCache = true;
        } else {
          const result = await transcribeAudioFile({
            filePath: localFile,
            language: cmdOpts.language,
            responseFormat: format === 'srt' ? 'srt' : 'verbose_json',
            config: aiConfig,
          });
          dto = {
            chat_id: 'local',
            msg_id: hashId,
            source_type: 'local_file',
            language: result.language ?? null,
            model: result.model,
            transcript: result.text,
            duration_sec: result.durationSec ?? null,
            created_at: new Date().toISOString(),
          };
          db.upsertAiTranscript(dto);
        }

        if (globalOpts.json || format === 'json') {
          emitJson({
            ok: true,
            count: 1,
            transcripts: [{ ...dto, file: localFile, cached: fromCache }],
          });
          return;
        }

        const outText = format === 'srt' ? toSrtOutput(dto.transcript, dto.duration_sec) : dto.transcript;
        process.stdout.write(`${outText}\n`);
        return;
      }

      // 2. Telegram channel/chat transcription path
      const specificId = cmdOpts.id ? Number(cmdOpts.id) : null;
      if (cmdOpts.id && (!Number.isInteger(specificId) || specificId! <= 0)) {
        throw new CliExitError(`Invalid --id "${cmdOpts.id}". Expected a positive integer.`, 2);
      }
      const range = cmdOpts.range ? parseMessageRange(cmdOpts.range) : null;

      if (globalOpts.dryRun) {
        let chatId = 'me';
        let chatTitle = 'Saved Messages / Dialog';
        if (cmdOpts.source) {
          const saved = await resolveOrPromptSavedChannel(cmdOpts.source, {
            message: 'Select channel for dry-run transcription:',
            globalOpts,
          });
          chatId = String(saved.channel.channel_id);
          chatTitle = saved.channel.title;
        }
        const stats = db.getAiArchiveStats(chatId);
        const payload = {
          ok: true,
          dry_run: true,
          chat_id: chatId,
          chat_title: chatTitle,
          target_id: specificId,
          range,
          limit,
          provider: 'gemini',
          model: aiConfig.chat.model,
          cached_transcripts_in_chat: stats.transcripts,
          save_to_notes: Boolean(cmdOpts.saveToNotes),
        };
        if (globalOpts.json || format === 'json') emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would scan up to ${limit} voice/audio message(s) in "${chatTitle}" via Gemini (${aiConfig.chat.model}). Cached: ${stats.transcripts}.`
          );
        }
        return;
      }

      let peer: unknown = 'me';
      let chatId = 'me';
      let chatTitle = 'Saved Messages';
      let client: ReturnType<typeof createTelegramClient>;

      if (cmdOpts.source) {
        const saved = await resolveOrPromptSavedChannel(cmdOpts.source, {
          message: 'Select a saved channel to transcribe voice/audio messages from:',
          globalOpts,
        });
        const activeAccount = await resolveCliActiveAccount(
          cmdOpts.account,
          interactive,
          'Select Telegram account to fetch audio messages:'
        );
        const conn = await withSpinner(
          'Connecting to Telegram...',
          () => connectAccountClient(activeAccount),
          { json: globalOpts.json, color: globalOpts.color }
        );
        client = conn.client;

        const savedChannelRow = db.getChannel(Number(saved.channel.channel_id), saved.channel.channel_type);
        if (savedChannelRow) {
          const resolved = await resolveChannelForAccount(client, activeAccount, savedChannelRow);
          peer = resolved.peer;
        } else {
          peer = await client.getEntity(saved.channel.channel_id);
        }
        chatId = String(saved.channel.channel_id);
        chatTitle = saved.channel.title;
      } else {
        const activeAccount = await resolveCliActiveAccount(
          cmdOpts.account,
          interactive,
          'Select Telegram account:'
        );
        const conn = await withSpinner(
          'Connecting to Telegram...',
          () => connectAccountClient(activeAccount),
          { json: globalOpts.json, color: globalOpts.color }
        );
        client = conn.client;
        writeLog(
          globalOpts,
          'info',
          `No --source passed; scanning Saved Messages (me) for ${accountDisplayName(activeAccount)}.`
        );
      }

      const results: Array<AiTranscriptDTO & { cached: boolean }> = [];
      const workDir = path.join(TEMP_FOLDER, `transcribe_${Date.now()}`);
      fs.mkdirSync(workDir, { recursive: true });

      try {
        await ensureConnected(client);
        const fetchedMsgs: Api.Message[] = [];
        await withSpinner(
          `Scanning "${chatTitle}" for voice/audio messages...`,
          async (update) => {
            if (specificId !== null) {
              const items = await client.getMessages(peer as never, { ids: [specificId] });
              for (const m of items) {
                if (m instanceof Api.Message) fetchedMsgs.push(m);
              }
              return;
            }
            let scanned = 0;
            for await (const m of client.iterMessages(peer as never, { limit: 300 })) {
              if (!(m instanceof Api.Message)) continue;
              if (range && (m.id < range.start || m.id > range.end)) continue;
              scanned++;
              if (getVoiceAudioMetadata(m)) {
                fetchedMsgs.push(m);
                if (fetchedMsgs.length >= limit) break;
              }
              if (scanned % 25 === 0) {
                update(`Scanning "${chatTitle}" (${scanned} msgs, ${fetchedMsgs.length} audio)...`);
              }
              if (scanned >= 300) break;
            }
            update(`Found ${fetchedMsgs.length} audio message(s)`);
          },
          { json: globalOpts.json, color: globalOpts.color }
        );

        if (fetchedMsgs.length === 0) {
          throw new CliExitError(
            specificId
              ? `Message #${specificId} was not found in "${chatTitle}".`
              : `No voice notes, video notes, or audio messages found in "${chatTitle}".`,
            1
          );
        }

        for (const msg of fetchedMsgs) {
          const meta = getVoiceAudioMetadata(msg);
          if (!meta) {
            if (specificId !== null) {
              throw new CliExitError(`Message #${msg.id} does not contain voice or audio media.`, 2);
            }
            continue;
          }

          const cached = !cmdOpts.force ? db.getAiTranscript(chatId, msg.id) : null;
          if (cached) {
            results.push({ ...cached, cached: true });
            continue;
          }

          if (meta.sizeBytes > DEFAULT_MAX_STT_UPLOAD_BYTES) {
            const mb = (meta.sizeBytes / (1024 * 1024)).toFixed(2);
            const limitMb = Math.round(DEFAULT_MAX_STT_UPLOAD_BYTES / (1024 * 1024));
            throw new CliExitError(
              `Message #${msg.id} (${mb} MB) exceeds Gemini's ${limitMb} MB inline audio limit. Compress or split the audio file before transcribing.`,
              2
            );
          }

          const tempFile = path.join(workDir, `msg_${msg.id}.${meta.ext}`);
          await client.downloadMedia(msg, { outputFile: tempFile });
          if (!fs.existsSync(tempFile) || fs.statSync(tempFile).size === 0) {
            throw new CliExitError(`Failed to download audio for message #${msg.id}.`, 1);
          }

          const res = await transcribeAudioFile({
            filePath: tempFile,
            mimeType: meta.mimeType,
            language: cmdOpts.language,
            responseFormat: format === 'srt' ? 'srt' : 'verbose_json',
            config: aiConfig,
          });

          const dto: AiTranscriptDTO = {
            chat_id: chatId,
            msg_id: msg.id,
            source_type: meta.sourceType,
            language: res.language ?? cmdOpts.language ?? null,
            model: res.model,
            transcript: res.text,
            duration_sec: res.durationSec ?? meta.durationSec,
            created_at: new Date().toISOString(),
          };
          db.upsertAiTranscript(dto);
          results.push({ ...dto, cached: false });
        }

        if (cmdOpts.saveToNotes && results.length > 0) {
          const noteBody = results
            .map(
              (r) =>
                `🎙 Transcript [${chatTitle} #${r.msg_id}] (${r.source_type}):\n${r.transcript}`
            )
            .join('\n\n---\n\n');
          for (const chunk of splitTelegramText(noteBody, 4096)) {
            await client.sendMessage('me', { message: chunk });
          }
          writeLog(globalOpts, 'success', `Saved ${results.length} transcript(s) to Saved Messages.`);
        }

        if (globalOpts.json || format === 'json') {
          emitJson({
            ok: true,
            chat_id: chatId,
            chat_title: chatTitle,
            count: results.length,
            transcripts: results,
          });
          return;
        }

        for (const r of results) {
          const tag = r.cached ? c.dim('[cached]') : c.green('[transcribed]');
          if (format === 'srt') {
            process.stdout.write(`# ${chatTitle} #${r.msg_id}\n${toSrtOutput(r.transcript, r.duration_sec)}\n\n`);
          } else {
            process.stdout.write(
              `${c.cyan(`[${chatTitle} #${r.msg_id}]`)} ${tag} (${r.source_type}):\n${r.transcript}\n\n`
            );
          }
        }
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
        await forceDisconnectTelegramClient(client);
      }
    });
}
