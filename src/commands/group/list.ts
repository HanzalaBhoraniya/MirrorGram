import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import { formatRecipientDisplayName } from '../../core/broadcaster.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';

export function registerGroupListCommand(groupCmd: Command): void {
  groupCmd
    .command('list')
    .description('List all saved contact groups with member counts')
    .action(async (commandOrOpts: unknown, maybeCommand?: Command) => {
      const command = (maybeCommand || commandOrOpts) as Command;
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      await initializeCoreStorage();
      const groups = db.listContactGroups();

      if (globalOpts.json) {
        emitJson(groups);
        return;
      }

      if (groups.length === 0) {
        writeLog(
          globalOpts,
          'info',
          'No contact groups saved yet. Run `mirrorgram group create <name>` or `mirrorgram group add <name> --from-dialogs`.'
        );
        return;
      }

      const table = renderTable(
        ['ID', 'Group Name', 'Members', 'Description', 'Created'],
        groups.map((g) => [
          `#${g.id}`,
          c.bold(g.name),
          c.cyan(String(g.member_count)),
          g.description ? g.description : c.dim('—'),
          c.dim(g.created_at.slice(0, 10)),
        ]),
        c
      );
      process.stdout.write(`${table}\n`);
    });

  groupCmd
    .command('show [name]')
    .description('Show all saved contacts inside a contact group')
    .action(async (nameArg: string | undefined, commandOrOpts: unknown, maybeCommand?: Command) => {
      const command = (maybeCommand || commandOrOpts) as Command;
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      let groupName = (nameArg || '').trim();
      if (!groupName) {
        const groups = db.listContactGroups();
        if (groups.length === 0) {
          throw new MissingPrerequisiteError('contact_group', {
            message: 'No contact groups exist yet. Run `mirrorgram group create <name>` first.',
            actionLabel: 'inspect a contact group',
          });
        }
        if (!interactive) {
          throw new CliExitError('Group name is required. Usage: mirrorgram group show <name>', 2);
        }
        const picked = await p.select({
          message: 'Select a contact group to inspect:',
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

      const members = db.listContactGroupMembers(group.id);

      if (globalOpts.json) {
        emitJson({ group, members });
        return;
      }

      writeLog(
        globalOpts,
        'info',
        `${c.bold(group.name)} (#${group.id}) — ${c.cyan(String(members.length))} member(s)${group.description ? ` · ${c.dim(group.description)}` : ''}`
      );

      if (members.length === 0) {
        writeLog(
          globalOpts,
          'info',
          `This group is empty. Run \`mirrorgram group add "${group.name}" --from-dialogs\` to populate it.`
        );
        return;
      }

      const table = renderTable(
        ['User ID', 'Display Name', 'Username', 'Mutual'],
        members.map((m) => [
          c.dim(m.user_id),
          formatRecipientDisplayName({
            user_id: m.user_id,
            first_name: m.first_name,
            last_name: m.last_name,
            username: m.username,
          }),
          m.username ? c.cyan(`@${m.username}`) : c.dim('—'),
          m.is_mutual ? c.green('mutual') : c.dim('no'),
        ]),
        c
      );
      process.stdout.write(`${table}\n`);
    });
}
