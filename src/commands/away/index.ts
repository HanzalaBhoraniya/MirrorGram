import type { Command } from 'commander';
import {
  attachAwayOptions,
  executeAwayAction,
  registerAwayStartCommand,
  type AwayCmdOptions,
} from './start.ts';

export function registerAwayCommands(program: Command): void {
  const awayCmd = program
    .command('away')
    .description('Cooldown-protected incoming DM auto-responder with contact & anti-loop guards');

  attachAwayOptions(awayCmd).action((opts: AwayCmdOptions, cmd: Command) =>
    executeAwayAction(opts, cmd)
  );

  registerAwayStartCommand(awayCmd);
}
