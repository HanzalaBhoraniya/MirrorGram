import * as p from '@clack/prompts';
import type { Command } from 'commander';
import type { TelegramClient } from 'telegram';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import {
  deleteMessagesInPeer,
  editMessageInPeer,
  forwardMessagesBetweenPeers,
  pinMessageInPeer,
  reactToMessageInPeer,
  readMessagesInPeer,
  searchMessagesInPeer,
  sendMessageToPeer,
} from '../../core/tg_primitives.ts';

async function withClientPool<T>(fn: (pool: Map<string, TelegramClient>) => Promise<T>): Promise<T> {
  await initializeCoreStorage();
  const pool = new Map<string, TelegramClient>();
  try {
    return await fn(pool);
  } finally {
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
  }
}

export function registerMsgCommands(program: Command): void {
  const msgCmd = program
    .command('msg')
    .description('Atomic message primitives: search, read, send, forward, edit, pin, react & delete');

  msgCmd
    .command('search')
    .description('Search messages inside a peer by keyword, sender, media type, extension, or date')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, title, or "me"')
    .option('-q, --query <text>', 'Search keyword')
    .option('--from <sender>', 'Filter by sender peer')
    .option('--types <list>', 'Comma-separated media types (doc,photo,video,audio,voice,gif)')
    .option('--ext <list>', 'Comma-separated file extensions (e.g. .pdf,.mp4)')
    .option('--after <date>', 'Min date YYYY-MM-DD')
    .option('--before <date>', 'Max date YYYY-MM-DD')
    .option('--limit <n>', 'Max results (1-50)', '20')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        searchMessagesInPeer(
          {
            peer: opts.peer,
            q: opts.query,
            from: opts.from,
            types: opts.types,
            ext: opts.ext,
            after: opts.after,
            before: opts.before,
            limit: Number(opts.limit),
            account: opts.account,
          },
          pool
        )
      );
      if (globalOpts.json) {
        emitJson({ ok: true, ...res });
        return;
      }
      const c = createColorizer(globalOpts.color);
      if ('mode' in res) {
        writeLog(globalOpts, 'info', `Searched ${res.accounts_searched} account(s): ${res.succeeded} ok, ${res.failed} failed.`);
        for (const entry of res.per_account) {
          if (entry.ok) {
            writeLog(globalOpts, 'info', `  ${entry.account}: ${entry.data.count} hit(s)`);
            for (const m of entry.data.messages) {
              process.stdout.write(`    #${m.id} (${m.date}) ${m.type} — ${m.preview}\n`);
            }
          } else {
            writeLog(globalOpts, 'warn', `  ${entry.account}: ${entry.error}`);
          }
        }
        return;
      }
      writeLog(globalOpts, 'info', `${c.bold(res.title)} (${res.peer}) — ${res.count} message(s)`);
      for (const m of res.messages) {
        const size = m.sizeMB !== undefined ? ` · ${m.sizeMB}MB` : '';
        const fn = m.filename ? ` [${m.filename}]` : '';
        process.stdout.write(`  #${m.id} (${m.date}) ${m.type}${size}${fn} — ${m.preview}\n`);
      }
    });

  msgCmd
    .command('read')
    .description('Read specific message IDs or latest N messages from a peer')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, title, or "me"')
    .option('--ids <list>', 'Comma-separated message IDs (max 25)')
    .option('--limit <n>', 'Latest N messages when --ids omitted (1-25)', '10')
    .option('--aggregate-only', 'Return compact type counts and date range without previews')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        readMessagesInPeer(
          {
            peer: opts.peer,
            ids: opts.ids,
            limit: Number(opts.limit),
            aggregate_only: Boolean(opts.aggregateOnly),
            account: opts.account,
          },
          pool
        )
      );
      if (globalOpts.json) {
        emitJson({ ok: true, ...res });
        return;
      }
      const c = createColorizer(globalOpts.color);
      if ('by_type' in res) {
        writeLog(globalOpts, 'info', `${c.bold(res.title)} (${res.peer}) — ${res.total} message(s): ${JSON.stringify(res.by_type)}`);
        return;
      }
      writeLog(globalOpts, 'info', `${c.bold(res.title)} (${res.peer}) — ${res.count} message(s)`);
      for (const m of res.messages) {
        process.stdout.write(`  #${m.id} (${m.date}) [${m.type}] ${m.preview}\n`);
      }
    });

  msgCmd
    .command('send')
    .description('Send one immediate message (or file attachment) to a single peer')
    .requiredOption('-t, --to <peer>', 'Recipient peer ID, @username, title, or "me"')
    .option('-m, --message <text>', 'Message text or caption')
    .option('--reply-to <id>', 'Reply to message ID')
    .option('--file <path>', 'Local file path to attach')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      if (!opts.message && !opts.file) {
        throw new CliExitError('Provide -m/--message or --file.', 2);
      }
      const res = await withClientPool((pool) =>
        sendMessageToPeer(
          {
            to: opts.to,
            text: opts.message,
            reply_to: opts.replyTo ? Number(opts.replyTo) : undefined,
            file: opts.file,
            account: opts.account,
          },
          pool,
          globalOpts.dryRun
        )
      );
      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        globalOpts.dryRun
          ? `[dry-run] Would send to ${res.title} (${res.peer}): ${res.preview}`
          : `Sent #${res.id} to ${res.title} (${res.peer}): ${res.preview}`
      );
    });

  msgCmd
    .command('forward')
    .description('Forward or copy (--drop-author) specific message IDs between peers (auto-switches to protected relay if source restricts forwarding)')
    .requiredOption('--from <peer>', 'Source peer ID, @username, title, or "me"')
    .requiredOption('--to <peer>', 'Destination peer ID, @username, title, or "me"')
    .requiredOption('--ids <list>', 'Comma-separated message IDs')
    .option('--drop-author', 'Copy without forwarded-from header')
    .option('--rebrand', 'Apply active rebrand_rules.json when relaying protected content')
    .option('--no-rebrand', 'Skip rebrand_rules.json even if enabled in config')
    .option('--no-relay-fallback', 'Fail with CHAT_FORWARDS_RESTRICTED instead of switching to download & re-upload relay')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const rebrandFlag = cmd.getOptionValueSource('rebrand') === 'cli' ? Boolean(opts.rebrand) : undefined;
      const res = await withClientPool((pool) =>
        forwardMessagesBetweenPeers(
          {
            from: opts.from,
            to: opts.to,
            ids: opts.ids,
            drop_author: Boolean(opts.dropAuthor),
            account: opts.account,
            ...(rebrandFlag === true ? { rebrand: true } : {}),
            ...(rebrandFlag === false ? { no_rebrand: true } : {}),
            relay_fallback: opts.relayFallback !== false,
          },
          pool,
          globalOpts.dryRun,
          {
            onStatus: (msg) => {
              if (!globalOpts.json) {
                writeLog(globalOpts, 'info', msg);
              }
            },
          }
        )
      );
      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      const routeLabel = `${res.fromTitle || res.from} → ${res.toTitle || res.to}`;
      if (globalOpts.dryRun) {
        const dryMsg =
          res.method === 'relay'
            ? `[dry-run] ${res.count} messages would be relayed via download & re-upload (noforwards) (${routeLabel})`
            : `[dry-run] Would forward ${res.count} message(s) from ${routeLabel}${res.drop_author ? ' (drop author)' : ''}`;
        writeLog(globalOpts, 'info', dryMsg);
        return;
      }
      const okMsg =
        res.method === 'relay'
          ? `Relayed ${res.relayedCount}/${res.count} message(s) via protected-content relay (${routeLabel})${res.failedCount > 0 ? ` · failed: ${res.failedCount}` : ''}`
          : `Forwarded ${res.count} message(s) from ${routeLabel}${res.drop_author ? ' (drop author)' : ''}`;
      writeLog(globalOpts, 'success', okMsg);
    });

  msgCmd
    .command('edit')
    .description('Edit text or caption of an outgoing/permitted message')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, title, or "me"')
    .requiredOption('--id <id>', 'Message ID to edit')
    .requiredOption('-m, --message <text>', 'New message text/caption')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        editMessageInPeer(
          {
            peer: opts.peer,
            id: Number(opts.id),
            text: opts.message,
            account: opts.account,
          },
          pool,
          globalOpts.dryRun
        )
      );
      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        globalOpts.dryRun
          ? `[dry-run] Would edit #${res.id} in ${res.peer}: ${res.preview}`
          : `Edited #${res.id} in ${res.peer}.`
      );
    });

  msgCmd
    .command('pin')
    .description('Pin or unpin a message ID in a peer')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, title, or "me"')
    .requiredOption('--id <id>', 'Message ID')
    .option('--unpin', 'Unpin instead of pin')
    .option('--no-silent', 'Notify members when pinning')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        pinMessageInPeer(
          {
            peer: opts.peer,
            id: Number(opts.id),
            unpin: Boolean(opts.unpin),
            silent: opts.silent !== false,
            account: opts.account,
          },
          pool,
          globalOpts.dryRun
        )
      );
      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      const verb = res.unpin ? 'unpin' : 'pin';
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        globalOpts.dryRun
          ? `[dry-run] Would ${verb} #${res.id} in ${res.peer}.`
          : `${res.unpin ? 'Unpinned' : 'Pinned'} #${res.id} in ${res.peer}.`
      );
    });

  msgCmd
    .command('react')
    .description('Add or clear a reaction emoji on a message ID')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, title, or "me"')
    .requiredOption('--id <id>', 'Message ID')
    .option('--emoji <emoji>', 'Reaction emoji (omit to clear)', '')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        reactToMessageInPeer(
          {
            peer: opts.peer,
            id: Number(opts.id),
            emoji: String(opts.emoji || ''),
            account: opts.account,
          },
          pool,
          globalOpts.dryRun
        )
      );
      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        globalOpts.dryRun
          ? `[dry-run] Would set reaction "${res.emoji || '(clear)'}" on #${res.id} in ${res.peer}.`
          : `Updated reaction "${res.emoji || '(clear)'}" on #${res.id} in ${res.peer}.`
      );
    });

  msgCmd
    .command('delete')
    .description('Delete specific message IDs (revoke for DMs/basic groups, channel delete for channels)')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, title, or "me"')
    .requiredOption('--ids <list>', 'Comma-separated message IDs')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool(async (pool) => {
        const preview = await deleteMessagesInPeer(
          { peer: opts.peer, ids: opts.ids, account: opts.account },
          pool,
          true
        );
        if (globalOpts.dryRun) return preview;

        if (!globalOpts.yes && canPromptInteractively(globalOpts)) {
          const ok = await p.confirm({
            message: `Delete ${preview.ids.length} message(s) from ${preview.title} (${preview.peer}) via ${preview.method}?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            return { ...preview, cancelled: true };
          }
        } else if (!globalOpts.yes) {
          throw new CliExitError(
            `Deleting ${preview.ids.length} message(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
            2
          );
        }
        return await deleteMessagesInPeer(
          { peer: opts.peer, ids: opts.ids, account: opts.account },
          pool,
          false
        );
      });

      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      if ((res as { cancelled?: boolean }).cancelled) {
        writeLog(globalOpts, 'warn', 'Cancelled.');
        return;
      }
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        globalOpts.dryRun
          ? `[dry-run] Would delete ${res.ids.length} message(s) (${res.ids.join(',')}) from ${res.title} (${res.peer}) via ${res.method}.`
          : `Deleted ${res.ids.length} message(s) from ${res.title} (${res.peer}) via ${res.method}.`
      );
    });
}
