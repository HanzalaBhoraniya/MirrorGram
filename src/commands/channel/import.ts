import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage, normalizeChannelId } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { normalizeRoleFilter, parseChannelInput } from '../../core/resolver.ts';
import {
  listAccountChannelDialogs,
  registerChannelManual,
  type DialogChannelPreview,
} from '../../core/telegram.ts';
import type { AccountDTO } from '../../types.ts';
import { normalizePhoneNumber } from '../../../server/paths.ts';

interface ChannelImportCmdOptions {
  account?: string;
  manual?: string;
  role?: string;
}

function findAccount(accounts: AccountDTO[], query: string): AccountDTO | null {
  const trimmed = query.trim();
  const normalizedPhone = normalizePhoneNumber(trimmed);
  const lower = trimmed.toLowerCase().replace(/^@+/, '');
  return (
    accounts.find((a) => a.phone === normalizedPhone || a.phone === trimmed) ||
    accounts.find((a) => a.masked_phone === trimmed) ||
    accounts.find((a) => (a.username || '').replace(/^@+/, '').toLowerCase() === lower) ||
    accounts.find((a) => (a.first_name || '').trim().toLowerCase() === lower) ||
    null
  );
}

export function registerChannelImportCommand(channelCmd: Command): void {
  channelCmd
    .command('import')
    .description('Import channel dialogs from Telegram or register a channel manually by ID, @username, or t.me link')
    .option('--account <id>', 'Account phone, @username, or name to scan dialogs from')
    .option('--manual <id_or_link>', 'Register a single channel by -100 ID, raw ID, @username, or t.me link')
    .option('--role <role>', 'Role to assign imported channels (source|dest)', 'source')
    .action(async (cmdOpts: ChannelImportCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);
      const channelType = normalizeRoleFilter(cmdOpts.role) || 'source';

      await initializeCoreStorage();

      // Mode 1: Manual ID / @username / t.me link registration
      if (cmdOpts.manual && cmdOpts.manual.trim()) {
        const locator = cmdOpts.manual.trim();
        const parsed = parseChannelInput(locator);

        if (globalOpts.dryRun) {
          const preview = {
            dry_run: true,
            mode: 'manual',
            locator,
            parsed,
            channel_type: channelType,
          };
          if (globalOpts.json) {
            emitJson(preview);
          } else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would resolve "${c.cyan(locator)}" via connected Telegram account and register as ${channelType.toUpperCase()}.`
            );
          }
          return;
        }

        const spinner = !globalOpts.json && process.stdout.isTTY ? p.spinner() : null;
        spinner?.start(`Resolving ${locator}...`);
        try {
          const channel = await registerChannelManual(locator, channelType);
          spinner?.stop(`Registered "${channel.title}".`);
          const payload = {
            ok: true,
            mode: 'manual',
            channel: {
              channel_id: String(channel.channel_id),
              title: channel.title,
              channel_type: channel.channel_type,
              username: channel.username ? `@${channel.username}` : null,
            },
          };
          if (globalOpts.json) {
            emitJson(payload);
          } else {
            writeLog(
              globalOpts,
              'success',
              `Registered ${c.bold(channel.title)} (${c.dim(String(channel.channel_id))}) as ${c.cyan(channel.channel_type.toUpperCase())}.`
            );
          }
        } catch (err) {
          spinner?.stop('Manual registration failed.');
          throw err;
        }
        return;
      }

      // Mode 2: Import dialogs from a connected Telegram account
      const accounts = db.listAccountsDTO();
      if (accounts.length === 0) {
        throw new CliExitError('No Telegram accounts connected yet. Run `mirrorgram auth login` first.');
      }

      let selectedAccount: AccountDTO | null = null;
      if (cmdOpts.account && cmdOpts.account.trim()) {
        selectedAccount = findAccount(accounts, cmdOpts.account);
        if (!selectedAccount) {
          throw new CliExitError(`Account "${cmdOpts.account}" not found in tele_manager.db.`);
        }
      } else if (accounts.length === 1) {
        selectedAccount = accounts[0];
      } else {
        if (!interactive) {
          throw new CliExitError(
            'Multiple accounts are connected. Specify `--account <phone|@username>` in non-interactive mode.',
            2
          );
        }
        const chosen = await p.select({
          message: 'Select Telegram account to scan channel dialogs from:',
          options: accounts.map((a) => ({
            value: a.phone,
            label: `${a.first_name || a.masked_phone}${a.username ? ` (@${a.username})` : ''} [${a.masked_phone}]`,
            hint: a.account_status || 'unknown',
          })),
        });
        if (p.isCancel(chosen)) throw new CliCancelledError();
        selectedAccount = accounts.find((a) => a.phone === String(chosen)) || null;
      }

      if (!selectedAccount) {
        throw new CliExitError('Could not resolve Telegram account.');
      }

      if (globalOpts.dryRun) {
        const preview = {
          dry_run: true,
          mode: 'dialogs',
          account: selectedAccount.masked_phone,
          channel_type: channelType,
        };
        if (globalOpts.json) {
          emitJson(preview);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would scan channel dialogs from ${c.cyan(selectedAccount.masked_phone)} and import selected channels as ${channelType.toUpperCase()}.`
          );
        }
        return;
      }

      const spinner = !globalOpts.json && process.stdout.isTTY ? p.spinner() : null;
      spinner?.start(`Fetching channel dialogs for ${selectedAccount.masked_phone}...`);
      let dialogs: DialogChannelPreview[];
      try {
        dialogs = await listAccountChannelDialogs(selectedAccount.phone);
        spinner?.stop(`Found ${dialogs.length} channel dialog(s).`);
      } catch (err) {
        spinner?.stop('Failed to fetch channel dialogs.');
        throw err;
      }

      if (dialogs.length === 0) {
        if (globalOpts.json) {
          emitJson({ ok: true, imported: 0, channels: [] });
        } else {
          writeLog(globalOpts, 'warn', 'No Telegram channels were found in this account.');
        }
        return;
      }

      let toImport: DialogChannelPreview[];
      if (interactive) {
        const picked = await p.multiselect({
          message: `Select channels to import as ${channelType.toUpperCase()}:`,
          options: dialogs.map((d) => {
            const tags: string[] = [];
            if (d.restricted) tags.push('noforwards');
            if (d.is_owner) tags.push('owner');
            else if (d.is_admin) tags.push('admin');
            else if (d.can_post) tags.push('can_post');
            if (d.already_saved_as.length > 0) tags.push(`saved:${d.already_saved_as.join(',')}`);
            return {
              value: d.channel_id,
              label: `${d.title} (${d.channel_id})`,
              hint: tags.join(' · ') || undefined,
            };
          }),
          required: true,
        });
        if (p.isCancel(picked)) throw new CliCancelledError();
        const pickedSet = new Set((picked as string[]).map(String));
        toImport = dialogs.filter((d) => pickedSet.has(d.channel_id));
      } else {
        // Non-interactive with --yes or --json: import all channels not yet saved in this role
        toImport = dialogs.filter((d) => !d.already_saved_as.includes(channelType));
      }

      const importedChannels: Array<{ channel_id: string; title: string; channel_type: string }> = [];
      db.runInTransaction(() => {
        for (const item of toImport) {
          const channelId = normalizeChannelId(item.channel_id);
          if (channelId === null) continue;
          const safeHash = /^-?\d+$/.test(String(item.access_hash || '0').trim())
            ? String(item.access_hash).trim()
            : '0';
          db.addChannel(channelId, item.title, channelType, item.username || null);
          db.saveChannelAccess({
            account_phone: selectedAccount!.phone,
            channel_id: channelId,
            channel_type: channelType,
            access_hash: safeHash,
            title: item.title,
            username: item.username || null,
            can_read: item.can_read,
            can_post: item.can_post,
            is_admin: item.is_admin,
            is_owner: item.is_owner,
            access_state: 'verified',
            permission_detail: {
              can_read: item.can_read,
              can_post: item.can_post,
              is_admin: item.is_admin,
              is_owner: item.is_owner,
              restricted: item.restricted,
            },
          });
          importedChannels.push({
            channel_id: String(channelId),
            title: item.title,
            channel_type: channelType,
          });
        }
      });

      if (globalOpts.json) {
        emitJson({
          ok: true,
          mode: 'dialogs',
          account: selectedAccount.masked_phone,
          imported: importedChannels.length,
          channels: importedChannels,
        });
      } else {
        writeLog(
          globalOpts,
          'success',
          `Imported ${c.bold(String(importedChannels.length))} channel(s) as ${c.cyan(channelType.toUpperCase())}.`
        );
      }
    });
}
