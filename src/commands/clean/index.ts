import type { Command } from 'commander';
import { registerCleanDeletedAccountsCommand } from './deleted-accounts.ts';
import { registerCleanMyMessagesCommand } from './my-messages.ts';
import { registerCleanServiceCommand } from './service.ts';

export function registerCleanCommands(program: Command): void {
  const cleanCmd = program
    .command('clean')
    .description('Safely clean old self-authored messages, service notices, and deleted-account DMs');

  registerCleanMyMessagesCommand(cleanCmd);
  registerCleanServiceCommand(cleanCmd);
  registerCleanDeletedAccountsCommand(cleanCmd);
}
