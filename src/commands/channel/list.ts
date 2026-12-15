import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { normalizeRoleFilter } from '../../core/resolver.ts';

interface ChannelListCmdOptions {
  role?: string;
}

export function extractNoForwards(permissionDetail: string | null | undefined): boolean {
  if (!permissionDetail) return false;
  try {
    const parsed = JSON.parse(permissionDetail) as { restricted?: unknown; noforwards?: unknown };
    return Boolean(parsed?.restricted || parsed?.noforwards);
  } catch {
    return false;
  }
}

export function registerChannelListCommand(channelCmd: Command): void {
  channelCmd
    .command('list')
    .description('List saved Telegram channels with IDs, roles, noforwards badges, and cursor progress')
    .option('--role <role>', 'Filter by channel role (source|dest)')
    .action(async (cmdOpts: ChannelListCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const roleFilter = normalizeRoleFilter(cmdOpts.role);

      await initializeCoreStorage();

      const allChannels = db.listChannelsDTO();
      const accessRows = db.listChannelAccessDTO();
      const restrictedKeys = new Set<string>();
      for (const row of accessRows) {
        if (extractNoForwards(row.permission_detail)) {
          restrictedKeys.add(`${row.channel_type}:${row.channel_id}`);
        }
      }

      const filtered = roleFilter
        ? allChannels.filter((ch) => ch.channel_type === roleFilter)
        : allChannels;

      const payload = filtered.map((ch) => {
        const noforwards = restrictedKeys.has(`${ch.channel_type}:${ch.channel_id}`);
        return {
          channel_id: ch.channel_id,
          title: ch.title,
          role: ch.channel_type === 'source' ? 'source' : 'dest',
          channel_type: ch.channel_type,
          username: ch.username ? `@${ch.username.replace(/^@+/, '')}` : null,
          noforwards,
          is_list: ch.is_list,
          is_completed: Boolean(ch.is_completed),
          progress: ch.progress || null,
          verified_accounts: ch.access_summary.filter((a) => a.access_state === 'verified').length,
        };
      });

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      if (payload.length === 0) {
        writeLog(
          globalOpts,
          'warn',
          roleFilter
            ? `No ${roleFilter} channels saved in tele_manager.db.`
            : 'No channels saved yet. Run `mirrorgram channel import` to add channels.'
        );
        return;
      }

      const rows = payload.map((ch) => {
        const roleBadge =
          ch.channel_type === 'source' ? c.cyan('SOURCE') : c.green('DEST');
        const badges: string[] = [];
        if (ch.noforwards) badges.push(c.yellow('noforwards'));
        if (ch.is_list) badges.push(c.magenta('list'));
        if (ch.is_completed) badges.push(c.green('completed'));
        const badgeText = badges.length > 0 ? badges.join(' ') : c.dim('standard');

        const progressText = ch.progress
          ? `#${ch.progress.last_scanned_id} (${ch.progress.completed_count} done${
              ch.progress.uncertain_count > 0 ? `, ${ch.progress.uncertain_count} uncertain` : ''
            })`
          : c.dim('—');

        const titleCell = ch.username
          ? `${ch.title} ${c.dim(ch.username)}`
          : ch.title;

        return [titleCell, c.dim(ch.channel_id), roleBadge, badgeText, progressText];
      });

      process.stdout.write(
        `${renderTable(['Title', 'Channel ID', 'Role', 'Flags', 'Progress'], rows, c)}\n`
      );
    });
}
