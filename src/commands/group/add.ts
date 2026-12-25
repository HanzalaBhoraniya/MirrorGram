import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  connectAccountClient,
  deduplicateRecipients,
  fetchPrivateDialogsFromTelegram,
  formatRecipientDisplayName,
  resolveUsersViaTelegram,
  selectActiveAccountRecord,
  type RecipientProfile,
} from '../../core/broadcaster.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { withSpinner } from '../../core/progress.ts';
import { accountDisplayName } from '../../../server/telegramClient.ts';
import type { AccountRecord } from '../../../server/db.ts';

interface GroupAddCmdOptions {
  fromDialogs?: boolean;
  mutual?: boolean;
  users?: string;
  account?: string;
}

function splitCommaList(raw?: string): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function resolveAccountForGroupAdd(
  accountQuery: string | undefined,
  interactive: boolean
): Promise<AccountRecord> {
  const accounts = db
    .listAccountsRaw()
    .filter((a) => !a.decryption_error && Boolean(a.session_string && a.session_string.trim()));

  if (accounts.length === 0) {
    throw new MissingPrerequisiteError('telegram_account', {
      message: 'No active Telegram accounts found. Run `mirrorgram auth login` first.',
      actionLabel: 'add contacts to a group',
    });
  }

  if (accountQuery && accountQuery.trim()) {
    const matched = selectActiveAccountRecord(accountQuery);
    if (!matched) {
      throw new CliExitError(`Account "${accountQuery}" not found or missing active session.`);
    }
    return matched;
  }

  if (accounts.length === 1) {
    return accounts[0];
  }

  if (!interactive) {
    throw new CliExitError(
      'Multiple Telegram accounts connected. Specify `--account <phone|@username>` in non-interactive mode.',
      2
    );
  }

  const chosen = await p.select({
    message: 'Select Telegram account to resolve contacts from:',
    options: accounts.map((a) => ({
      value: a.phone,
      label: accountDisplayName(a),
      hint: a.account_status || 'active',
    })),
  });
  if (p.isCancel(chosen)) throw new CliCancelledError();
  const picked = accounts.find((a) => a.phone === String(chosen));
  if (!picked) throw new CliExitError('Could not resolve selected Telegram account.');
  return picked;
}

export function registerGroupAddCommand(groupCmd: Command): void {
  groupCmd
    .command('add [name]')
    .description('Add contacts to a group via @usernames/IDs or interactive Telegram DM dialog picker')
    .option('--from-dialogs', 'Pick contacts from recent private Telegram DM dialogs')
    .option('--mutual', 'Restrict dialog contacts to mutual contacts only')
    .option('--users <list>', 'Comma-separated @usernames, phone numbers, or numeric user IDs')
    .option('--account <id>', 'Account phone, @username, or name to resolve contacts from')
    .action(async (nameArg: string | undefined, cmdOpts: GroupAddCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      // 1. Resolve or prompt for target group name
      let groupName = (nameArg || '').trim();
      if (!groupName) {
        if (!interactive) {
          throw new CliExitError('Group name is required. Usage: mirrorgram group add <name> [options]', 2);
        }
        const existingGroups = db.listContactGroups();
        if (existingGroups.length > 0) {
          const picked = await p.select({
            message: 'Select contact group to add members into:',
            options: [
              ...existingGroups.map((g) => ({
                value: g.name,
                label: g.name,
                hint: `${g.member_count} member(s)`,
              })),
              { value: '__new__', label: '+ Create a new group', hint: 'Enter a new group name' },
            ],
          });
          if (p.isCancel(picked)) throw new CliCancelledError();
          if (picked === '__new__') {
            const newName = await p.text({
              message: 'New group name:',
              placeholder: 'VIP Buyers',
              validate: (v) => (!v || !v.trim() ? 'Group name cannot be empty.' : undefined),
            });
            if (p.isCancel(newName)) throw new CliCancelledError();
            groupName = String(newName).trim();
          } else {
            groupName = String(picked);
          }
        } else {
          const newName = await p.text({
            message: 'New group name:',
            placeholder: 'VIP Buyers',
            validate: (v) => (!v || !v.trim() ? 'Group name cannot be empty.' : undefined),
          });
          if (p.isCancel(newName)) throw new CliCancelledError();
          groupName = String(newName).trim();
        }
      }

      // 2. Ensure group exists (auto-create with confirmation or --yes)
      let existingGroup = db.getContactGroup(groupName);
      let willCreateGroup = false;
      if (!existingGroup) {
        if (globalOpts.yes) {
          willCreateGroup = true;
        } else if (interactive) {
          const confirmCreate = await p.confirm({
            message: `Group "${groupName}" does not exist yet. Create it now?`,
            initialValue: true,
          });
          if (p.isCancel(confirmCreate) || !confirmCreate) {
            throw new CliCancelledError('Group creation cancelled.');
          }
          willCreateGroup = true;
        } else {
          throw new CliExitError(
            `Contact group "${groupName}" does not exist. Run \`mirrorgram group create "${groupName}"\` or pass \`--yes\` to auto-create it.`,
            1
          );
        }
      }

      const userQueries = splitCommaList(cmdOpts.users);
      const useDialogs = Boolean(cmdOpts.fromDialogs) || (userQueries.length === 0 && interactive);

      if (userQueries.length === 0 && !useDialogs) {
        throw new CliExitError(
          'Specify `--users <@user1,@user2>` or `--from-dialogs` when adding members non-interactively.',
          2
        );
      }

      const account = await resolveAccountForGroupAdd(cmdOpts.account, interactive);

      if (globalOpts.dryRun) {
        const preview = {
          ok: true,
          dry_run: true,
          group: existingGroup ? existingGroup.name : groupName,
          will_create_group: willCreateGroup,
          mode: userQueries.length > 0 ? 'users' : 'from_dialogs',
          mutual_only: Boolean(cmdOpts.mutual),
          users: userQueries,
          account: accountDisplayName(account),
        };
        if (globalOpts.json) {
          emitJson(preview);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would ${willCreateGroup ? 'create and ' : ''}populate group "${c.cyan(groupName)}" via ${accountDisplayName(account)} (${userQueries.length > 0 ? `${userQueries.length} user(s)` : cmdOpts.mutual ? 'mutual DM dialogs' : 'private DM dialogs'}).`
          );
        }
        return;
      }

      const { client } = await withSpinner(
        `Connecting ${accountDisplayName(account)} to Telegram...`,
        () => connectAccountClient(account),
        { json: globalOpts.json, color: globalOpts.color }
      );
      let selectedRecipients: RecipientProfile[] = [];
      let failedLookups: Array<{ query: string; reason: string }> = [];

      try {
        if (userQueries.length > 0) {
          const res = await withSpinner(
            `Resolving ${userQueries.length} user(s)...`,
            () => resolveUsersViaTelegram(client, userQueries),
            { json: globalOpts.json, color: globalOpts.color }
          );
          selectedRecipients = res.resolved;
          failedLookups = res.failed;
        } else {
          const dialogs = await withSpinner(
            cmdOpts.mutual
              ? 'Fetching mutual private DM dialogs...'
              : 'Fetching private DM dialogs...',
            () =>
              fetchPrivateDialogsFromTelegram(client, {
                mutualOnly: Boolean(cmdOpts.mutual),
              }),
            { json: globalOpts.json, color: globalOpts.color }
          );

          if (dialogs.length === 0) {
            throw new CliExitError(
              cmdOpts.mutual
                ? 'No mutual private DM contacts found on this account.'
                : 'No private DM contacts found on this account.'
            );
          }

          if (interactive) {
            const pickedIds = await p.multiselect({
              message: `Select contacts to add to "${groupName}" (Space to toggle, Enter to confirm):`,
              options: dialogs.map((d) => ({
                value: d.user_id,
                label: formatRecipientDisplayName(d),
                hint: [d.is_mutual ? 'mutual' : null, `ID ${d.user_id}`].filter(Boolean).join(' · '),
              })),
              required: true,
            });
            if (p.isCancel(pickedIds)) throw new CliCancelledError();
            const chosenSet = new Set(pickedIds.map(String));
            selectedRecipients = dialogs.filter((d) => chosenSet.has(d.user_id));
          } else {
            selectedRecipients = dialogs;
          }
        }
      } finally {
        await client.disconnect().catch(() => {});
      }

      selectedRecipients = deduplicateRecipients(selectedRecipients);

      if (selectedRecipients.length === 0) {
        if (failedLookups.length > 0 && globalOpts.json) {
          emitJson({ ok: false, group: groupName, added: 0, failed: failedLookups });
        }
        throw new CliExitError(
          failedLookups.length > 0
            ? `No valid users resolved: ${failedLookups.map((f) => `${f.query} (${f.reason})`).join('; ')}`
            : 'No contacts selected to add.'
        );
      }

      if (!existingGroup) {
        existingGroup = db.createContactGroup(groupName);
      }

      const upsertRes = db.upsertContactGroupMembers(existingGroup.id, selectedRecipients);
      const updatedGroup = db.getContactGroup(existingGroup.id)!;

      if (globalOpts.json) {
        emitJson({
          ok: true,
          group: updatedGroup,
          created_group: willCreateGroup,
          added: upsertRes.added,
          updated: upsertRes.updated,
          failed: failedLookups,
        });
      } else {
        writeLog(
          globalOpts,
          'success',
          `Group ${c.bold(updatedGroup.name)}: added ${c.green(String(upsertRes.added))}, updated ${upsertRes.updated} (total members: ${c.cyan(String(updatedGroup.member_count))}).`
        );
        for (const f of failedLookups) {
          writeLog(globalOpts, 'warn', `Could not resolve "${f.query}": ${f.reason}`);
        }
      }
    });
}
