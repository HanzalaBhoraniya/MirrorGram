import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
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

interface GroupRemoveCmdOptions {
  users?: string;
}

export function registerGroupRemoveCommand(groupCmd: Command): void {
  groupCmd
    .command('remove [name]')
    .description('Remove specific members from a group (--users) or delete the entire group')
    .option('--users <list>', 'Comma-separated @usernames, phone numbers, or user IDs to remove')
    .action(async (nameArg: string | undefined, cmdOpts: GroupRemoveCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      let groupName = (nameArg || '').trim();
      if (!groupName) {
        const groups = db.listContactGroups();
        if (groups.length === 0) {
          throw new MissingPrerequisiteError('contact_group', {
            message: 'No contact groups exist.',
            actionLabel: 'remove members from a contact group',
          });
        }
        if (!interactive) {
          throw new CliExitError('Group name is required. Usage: mirrorgram group remove <name> [--users ...]', 2);
        }
        const picked = await p.select({
          message: 'Select contact group:',
          options: groups.map((g) => ({
            value: g.name,
            label: g.name,
            hint: `${g.member_count} member(s)`,
          })),
        });
        if (p.isCancel(picked)) throw new CliCancelledError();
        groupName = String(picked);
      }

      const group = db.getContactGroup(groupName);
      if (!group) {
        throw new CliExitError(`Contact group "${groupName}" not found.`);
      }

      const userQueries = String(cmdOpts.users || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      // Mode 1: Remove specific members
      if (userQueries.length > 0) {
        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            action: 'remove_members',
            group: group.name,
            users: userQueries,
          };
          if (globalOpts.json) emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would remove ${userQueries.length} query/queries from group "${c.cyan(group.name)}".`
            );
          }
          return;
        }

        const res = db.removeContactGroupMembers(group.id, userQueries);
        if (globalOpts.json) {
          emitJson({
            ok: true,
            action: 'remove_members',
            group: group.name,
            removed: res.removed,
            remaining: res.remaining,
          });
        } else {
          writeLog(
            globalOpts,
            res.removed > 0 ? 'success' : 'warn',
            `Removed ${res.removed} member(s) from ${c.bold(group.name)} (${res.remaining} remaining).`
          );
        }
        return;
      }

      // Mode 2: Delete entire group
      if (!globalOpts.dryRun && !globalOpts.yes) {
        if (!interactive) {
          throw new CliExitError(
            `Deleting group "${group.name}" requires confirmation. Re-run with \`--yes\` to delete non-interactively.`,
            2
          );
        }
        const confirmed = await p.confirm({
          message: `Delete contact group "${group.name}" (${group.member_count} member(s))?`,
          initialValue: false,
        });
        if (p.isCancel(confirmed) || !confirmed) {
          throw new CliCancelledError('Group deletion cancelled.');
        }
      }

      if (globalOpts.dryRun) {
        const payload = {
          ok: true,
          dry_run: true,
          action: 'delete_group',
          group: group.name,
          member_count: group.member_count,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would delete group "${c.cyan(group.name)}" (${group.member_count} member(s)).`
          );
        }
        return;
      }

      db.deleteContactGroup(group.id);
      if (globalOpts.json) {
        emitJson({ ok: true, action: 'delete_group', deleted: group.name });
      } else {
        writeLog(globalOpts, 'success', `Deleted contact group ${c.bold(group.name)}.`);
      }
    });
}
