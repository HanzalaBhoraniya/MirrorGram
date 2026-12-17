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

interface GroupCreateCmdOptions {
  description?: string;
}

export function registerGroupCreateCommand(groupCmd: Command): void {
  groupCmd
    .command('create [name]')
    .description('Create a new named recipient contact group in tele_manager.db')
    .option('-d, --description <text>', 'Optional description for this contact group')
    .action(async (nameArg: string | undefined, cmdOpts: GroupCreateCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      let name = (nameArg || '').trim();
      let description = (cmdOpts.description || '').trim();

      if (!name) {
        if (!interactive) {
          throw new CliExitError('Group name is required. Usage: mirrorgram group create <name>', 2);
        }
        const entered = await p.text({
          message: 'Contact group name:',
          placeholder: 'VIP Buyers',
          validate: (val) => (!val || !val.trim() ? 'Group name cannot be empty.' : undefined),
        });
        if (p.isCancel(entered)) throw new CliCancelledError();
        name = String(entered).trim();

        if (!cmdOpts.description) {
          const descInput = await p.text({
            message: 'Description (optional):',
            placeholder: 'Customers who opted into product updates',
            defaultValue: '',
          });
          if (p.isCancel(descInput)) throw new CliCancelledError();
          description = String(descInput || '').trim();
        }
      }

      if (globalOpts.dryRun) {
        const existing = db.getContactGroup(name);
        const payload = {
          ok: true,
          dry_run: true,
          action: 'group_create',
          name,
          description,
          already_exists: Boolean(existing),
        };
        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'info',
            existing
              ? `[dry-run] Group "${c.cyan(existing.name)}" already exists.`
              : `[dry-run] Would create contact group "${c.cyan(name)}".`
          );
        }
        return;
      }

      try {
        const group = db.createContactGroup(name, description);
        if (globalOpts.json) {
          emitJson({ ok: true, group });
        } else {
          writeLog(
            globalOpts,
            'success',
            `Created contact group ${c.bold(group.name)} (ID #${group.id})${group.description ? ` — ${c.dim(group.description)}` : ''}.`
          );
        }
      } catch (err) {
        throw new CliExitError(err instanceof Error ? err.message : String(err), 1);
      }
    });
}
