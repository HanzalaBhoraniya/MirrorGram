import type { Command } from 'commander';
import { registerLaunchCheckCommand } from './check.ts';

export function registerLaunchCommands(program: Command): void {
  const launchCmd = program
    .command('launch')
    .description('Pre-post readiness checks for Telegram groups & communities');

  registerLaunchCheckCommand(launchCmd);
}
