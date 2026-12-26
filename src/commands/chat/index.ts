import * as p from '@clack/prompts';
import type { Command } from 'commander';
import type { TelegramClient } from 'telegram';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import {
  joinChatOrInvite,
  leaveChatPeer,
  listMembersInPeer,
  resolvePeerRecord,
  setDialogUnreadFlag,
  setPeerFolderId,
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

export function registerChatCommands(program: Command): void {
  const chatCmd = program
    .command('chat')
    .description('Atomic peer/chat primitives: resolve, members, unread-flag, folder, join & leave');

  chatCmd
    .command('resolve')
    .description('Resolve a person/DM, @username, group, channel, or "me" into peer metadata')
    .requiredOption('-q, --query <query>', 'Name, @username, ID, t.me link, or "me"')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const r = await withClientPool((pool) =>
        resolvePeerRecord(opts.query, pool, { account: opts.account })
      );
      const payload = {
        peer: r.peer,
        peerId: r.peerId,
        accessHashCached: r.accessHashCached,
        title: r.title,
        username: r.username,
        type: r.type,
      };
      if (globalOpts.json) {
        emitJson({ ok: true, ...payload });
        return;
      }
      const c = createColorizer(globalOpts.color);
      const handle = payload.username ? ` (${payload.username})` : '';
      writeLog(
        globalOpts,
        'info',
        `${c.bold(payload.title)}${handle} · peer=${payload.peer} · type=${payload.type}`
      );
    });

  chatCmd
    .command('members')
    .description('List accessible participants of a group or channel (capped <=50)')
    .requiredOption('-p, --peer <peer>', 'Group/channel ID, @username, or title')
    .option('-q, --query <text>', 'Optional search filter')
    .option('--limit <n>', 'Max members (1-50)', '25')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        listMembersInPeer(
          {
            peer: opts.peer,
            q: opts.query,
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
      writeLog(
        globalOpts,
        'info',
        `${c.bold(res.title)} (${res.peer}) — showing ${res.count} of ${res.total} member(s)`
      );
      for (const m of res.members) {
        const handle = m.username ? ` (${m.username})` : '';
        const botTag = m.bot ? ' [bot]' : '';
        process.stdout.write(`  ${m.id} — ${m.name}${handle}${botTag}\n`);
      }
    });

  chatCmd
    .command('unread-flag')
    .description('Mark a dialog unread or clear its unread flag manually')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, or title')
    .option('--unread', 'Mark dialog unread (default)')
    .option('--read', 'Clear unread flag')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const unread = opts.read ? false : true;
      const res = await withClientPool((pool) =>
        setDialogUnreadFlag(
          { peer: opts.peer, unread, account: opts.account },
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
          ? `[dry-run] Would mark ${res.title} (${res.peer}) as ${res.unread ? 'unread' : 'read'}.`
          : `Marked ${res.title} (${res.peer}) as ${res.unread ? 'unread' : 'read'}.`
      );
    });

  chatCmd
    .command('folder')
    .description('Archive/unarchive (folder_id: 1 or 0) or move a peer into a Telegram folder ID')
    .requiredOption('-p, --peer <peer>', 'Peer ID, @username, or title')
    .requiredOption('--folder-id <id>', 'Folder ID (0=main/unarchive, 1=archive)')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        setPeerFolderId(
          { peer: opts.peer, folder_id: Number(opts.folderId), account: opts.account },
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
          ? `[dry-run] Would move ${res.title} (${res.peer}) to folder ${res.folder_id}.`
          : `Moved ${res.title} (${res.peer}) to folder ${res.folder_id}.`
      );
    });

  chatCmd
    .command('join')
    .description('Join a public @username channel/group or private t.me/+ invite hash')
    .requiredOption('-t, --target <target>', '@username, t.me link, or private invite hash/link')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool((pool) =>
        joinChatOrInvite({ target: opts.target, account: opts.account }, pool, globalOpts.dryRun)
      );
      if (globalOpts.json) {
        emitJson(res);
        return;
      }
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        globalOpts.dryRun
          ? `[dry-run] Would join ${res.title}.`
          : `Joined ${res.title} (${res.peer}).`
      );
    });

  chatCmd
    .command('leave')
    .description('Leave a Telegram channel or group')
    .requiredOption('-p, --peer <peer>', 'Channel/group ID, @username, or title')
    .option('--account <selector>', 'Account selector')
    .action(async (opts, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const res = await withClientPool(async (pool) => {
        const preview = await leaveChatPeer(
          { peer: opts.peer, account: opts.account },
          pool,
          true
        );
        if (globalOpts.dryRun) return preview;

        if (!globalOpts.yes && canPromptInteractively(globalOpts)) {
          const ok = await p.confirm({
            message: `Leave ${preview.title} (${preview.peer})?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            return { ...preview, cancelled: true };
          }
        }
        return await leaveChatPeer({ peer: opts.peer, account: opts.account }, pool, false);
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
          ? `[dry-run] Would leave ${res.title} (${res.peer}).`
          : `Left ${res.title} (${res.peer}).`
      );
    });
}
