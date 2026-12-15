import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import {
  normalizeRoleFilter,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';
import { repairSavedChannelEntity } from '../../core/telegram.ts';

interface ChannelRepairCmdOptions {
  toggleRole?: boolean;
  role?: string;
}

export function registerChannelRepairCommand(channelCmd: Command): void {
  channelCmd
    .command('repair [channel]')
    .description('Repair stale channel entity access hashes and/or toggle SOURCE ↔ DESTINATION roles')
    .option('--toggle-role', 'Switch the channel role between SOURCE and DESTINATION')
    .option('--role <role>', 'Filter saved channel lookup by current role (source|dest)')
    .action(async (channelArg: string | undefined, cmdOpts: ChannelRepairCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);
      const roleFilter = normalizeRoleFilter(cmdOpts.role);

      await initializeCoreStorage();

      const { channel } = await resolveOrPromptSavedChannel(channelArg, {
        message: 'Select a saved channel to repair or toggle role:',
        role: roleFilter,
        globalOpts,
      });

      const channelId = Number(channel.channel_id);
      const currentType = channel.channel_type;
      const toggledType = currentType === 'source' ? 'destination' : 'source';

      let doRepair = true;
      let doToggle = Boolean(cmdOpts.toggleRole);

      if (!cmdOpts.toggleRole && interactive) {
        const mode = await p.select({
          message: `Choose action for "${channel.title}" [${currentType.toUpperCase()}]:`,
          options: [
            { value: 'repair', label: 'Repair entity & refresh access_hash across accounts' },
            {
              value: 'toggle',
              label: `Toggle role: ${currentType.toUpperCase()} → ${toggledType.toUpperCase()}`,
            },
            {
              value: 'both',
              label: `Toggle role (${currentType.toUpperCase()} → ${toggledType.toUpperCase()}) AND repair entity`,
            },
          ],
        });
        if (p.isCancel(mode)) throw new CliCancelledError();
        doRepair = mode === 'repair' || mode === 'both';
        doToggle = mode === 'toggle' || mode === 'both';
      }

      if (globalOpts.dryRun) {
        const preview = {
          dry_run: true,
          action: 'channel_repair',
          channel_id: channel.channel_id,
          title: channel.title,
          current_role: currentType,
          target_role: doToggle ? toggledType : currentType,
          will_toggle_role: doToggle,
          will_repair_entity: doRepair,
        };
        if (globalOpts.json) {
          emitJson(preview);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Channel "${c.bold(channel.title)}" (${channel.channel_id}): ${
              doToggle ? `would toggle role ${currentType.toUpperCase()} → ${toggledType.toUpperCase()}` : 'role unchanged'
            }${doRepair ? '; would refresh access_hash across connected accounts.' : '.'}`
          );
        }
        return;
      }

      let activeType = currentType;
      if (doToggle) {
        db.changeChannelType(channelId, currentType, toggledType);
        activeType = toggledType;
        if (!globalOpts.json) {
          writeLog(
            globalOpts,
            'success',
            `Switched "${c.bold(channel.title)}" role: ${c.dim(currentType.toUpperCase())} → ${c.cyan(activeType.toUpperCase())}.`
          );
        }
      }

      let repairResult: { verifiedAccounts: number; title: string } | null = null;
      if (doRepair) {
        const spinner = !globalOpts.json && process.stdout.isTTY ? p.spinner() : null;
        spinner?.start(`Repairing entity for "${channel.title}"...`);
        try {
          repairResult = await repairSavedChannelEntity(channelId, activeType);
          spinner?.stop(
            `Repaired "${repairResult.title}" (${repairResult.verifiedAccounts} account(s) verified).`
          );
        } catch (err) {
          spinner?.stop('Channel entity repair failed.');
          throw err;
        }
      }

      const payload = {
        ok: true,
        channel_id: String(channelId),
        title: repairResult?.title || channel.title,
        role: activeType === 'source' ? 'source' : 'dest',
        role_toggled: doToggle,
        verified_accounts: repairResult?.verifiedAccounts ?? null,
      };

      if (globalOpts.json) {
        emitJson(payload);
      } else if (repairResult) {
        writeLog(
          globalOpts,
          'success',
          `Verified ${c.bold(String(repairResult.verifiedAccounts))} account(s) for "${c.bold(repairResult.title)}" [${c.cyan(activeType.toUpperCase())}].`
        );
      }
    });
}
