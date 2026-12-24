import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import { resolveCliActiveAccount } from '../../core/qol.ts';
import { accountDisplayName } from '../../../server/telegramClient.ts';

interface NoteCmdOptions {
  file?: string;
  account?: string;
}

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
    process.stdin.on('error', () => resolve(''));
  });
}

export async function executeQuickNoteAction(
  textParts: string[],
  cmdOpts: NoteCmdOptions,
  command: Command
): Promise<void> {
  const globalOpts = resolveGlobalOptions(command);
  const interactive = canPromptInteractively(globalOpts);

  let mediaPath: string | null = null;
  if (cmdOpts.file && cmdOpts.file.trim()) {
    const resolved = path.resolve(cmdOpts.file.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new CliExitError(`Attachment file not found: ${resolved}`, 1);
    }
    mediaPath = resolved;
  }

  let noteText = (textParts || []).join(' ').trim();
  if (!noteText) {
    noteText = await readStdinIfPiped();
  }
  if (!noteText && !mediaPath && interactive) {
    const entered = await p.text({
      message: 'Quick note for Saved Messages:',
      validate: (v) => (!v || !v.trim() ? 'Note text cannot be empty.' : undefined),
    });
    if (p.isCancel(entered)) throw new CliCancelledError();
    noteText = String(entered).trim();
  }

  if (!noteText && !mediaPath) {
    throw new CliExitError(
      'Provide note text (`mirrorgram note "Buy milk"`), pipe via stdin, or pass `--file <path>`.',
      2
    );
  }

  if (globalOpts.dryRun) {
    const payload = {
      ok: true,
      dry_run: true,
      target: 'me',
      message: noteText || null,
      media_path: mediaPath,
    };
    if (globalOpts.json) emitJson(payload);
    else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Would push ${mediaPath ? `file "${path.basename(mediaPath)}"` : 'note'} to Saved Messages (me).`
      );
    }
    return;
  }

  await initializeCoreStorage();
  const account = await resolveCliActiveAccount(
    cmdOpts.account,
    interactive,
    'Select Telegram account for Saved Messages:'
  );
  const { client } = await withSpinner(
    'Connecting to Telegram...',
    () => connectAccountClient(account),
    { json: globalOpts.json, color: globalOpts.color }
  );
  try {
    let sent: { id?: number } | null = null;
    if (mediaPath) {
      sent = (await client.sendFile('me', {
        file: mediaPath,
        caption: noteText || undefined,
      })) as { id?: number };
    } else {
      sent = (await client.sendMessage('me', {
        message: noteText,
      })) as { id?: number };
    }

    if (globalOpts.json) {
      emitJson({
        ok: true,
        account: accountDisplayName(account),
        target: 'me',
        msg_id: sent?.id ?? null,
        message: noteText || null,
        media_path: mediaPath,
      });
    } else {
      writeLog(
        globalOpts,
        'success',
        `Saved to Telegram Saved Messages${sent?.id ? ` (#${sent.id})` : ''}.`
      );
    }
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export function registerScheduleNoteCommand(scheduleCmd: Command): void {
  scheduleCmd
    .command('note [text...]')
    .description('Push a quick text note, stdin pipe, or file straight to Saved Messages (me)')
    .option('--file <path>', 'Attach a local file to Saved Messages')
    .option('--account <id>', 'Account phone, @username, or name')
    .action((textParts: string[], cmdOpts: NoteCmdOptions, command: Command) =>
      executeQuickNoteAction(textParts, cmdOpts, command)
    );
}

export function registerTopLevelNoteCommand(program: Command): void {
  program
    .command('note [text...]')
    .description('Shortcut: push a quick text note, stdin pipe, or file straight to Saved Messages (me)')
    .option('--file <path>', 'Attach a local file to Saved Messages')
    .option('--account <id>', 'Account phone, @username, or name')
    .action((textParts: string[], cmdOpts: NoteCmdOptions, command: Command) =>
      executeQuickNoteAction(textParts, cmdOpts, command)
    );
}
