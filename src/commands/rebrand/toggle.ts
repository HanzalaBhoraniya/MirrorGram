import type { Command } from 'commander';
import { REBRAND_RULES_FILE } from '../../../server/paths.ts';
import { loadRebrandRules, saveRebrandRules } from '../../../server/rebrand.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { COVER_MODE_LABELS, parseCoverMode } from './config.ts';

interface RebrandToggleCmdOptions {
  enable?: boolean;
  disable?: boolean;
  coverMode?: string;
}

export function registerRebrandToggleCommand(rebrandCmd: Command): void {
  rebrandCmd
    .command('toggle')
    .description('Enable/disable the rebrand engine and switch video cover mode (0=Off, 1=Hybrid, 2=Full)')
    .option('--enable', 'Enable caption & media rebranding')
    .option('--disable', 'Disable caption & media rebranding')
    .option('--cover-mode <mode>', 'Set video cover mode: 0 (Off), 1 (Hybrid), 2 (Full Video Rebrand)')
    .action(async (cmdOpts: RebrandToggleCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      if (cmdOpts.enable && cmdOpts.disable) {
        throw new CliExitError('Cannot pass both `--enable` and `--disable` together.', 2);
      }

      const current = loadRebrandRules();
      const next = { ...current };

      if (cmdOpts.enable) {
        next.enabled = true;
      } else if (cmdOpts.disable) {
        next.enabled = false;
      } else if (cmdOpts.coverMode === undefined) {
        // Flip when called with no flags
        next.enabled = !current.enabled;
      }

      if (cmdOpts.coverMode !== undefined) {
        next.thumbnail_mode = parseCoverMode(cmdOpts.coverMode);
      }

      const finalRules = globalOpts.dryRun ? next : saveRebrandRules(next);

      const payload = {
        ok: true,
        dry_run: globalOpts.dryRun,
        enabled: finalRules.enabled,
        cover_mode: finalRules.thumbnail_mode,
        cover_mode_label: COVER_MODE_LABELS[finalRules.thumbnail_mode],
        config_path: REBRAND_RULES_FILE,
      };

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      const prefix = globalOpts.dryRun ? '[dry-run] Would set ' : '';
      writeLog(
        globalOpts,
        globalOpts.dryRun ? 'info' : 'success',
        `${prefix}Rebrand engine: ${
          finalRules.enabled ? c.green('ENABLED') : c.yellow('DISABLED')
        } | Cover mode: ${c.cyan(`${finalRules.thumbnail_mode}`)} (${COVER_MODE_LABELS[finalRules.thumbnail_mode]})`
      );
    });
}
