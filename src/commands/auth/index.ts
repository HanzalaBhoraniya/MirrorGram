import type { Command } from 'commander';
import { registerAuthLoginCommand } from './login.ts';
import { registerAuthLogoutCommand } from './logout.ts';
import { registerAuthStatusCommand } from './status.ts';
import { registerAuthVaultCommand } from './vault.ts';

export function registerAuthCommands(program: Command): Command {
  const authCmd = program
    .command('auth')
    .description('Manage Telegram accounts, encrypted sessions, vault, and account health');

  registerAuthLoginCommand(authCmd);
  registerAuthStatusCommand(authCmd);
  registerAuthLogoutCommand(authCmd);
  registerAuthVaultCommand(authCmd);

  return authCmd;
}
