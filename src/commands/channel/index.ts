import type { Command } from 'commander';
import { registerChannelCreateCommand } from './create.ts';
import { registerChannelImportCommand } from './import.ts';
import { registerChannelListCommand } from './list.ts';
import { registerChannelPermissionsCommand } from './permissions.ts';
import { registerChannelRepairCommand } from './repair.ts';

export function registerChannelCommands(program: Command): Command {
  const channelCmd = program
    .command('channel')
    .description('Discover, import, create, audit permissions, and repair Telegram channels');

  registerChannelListCommand(channelCmd);
  registerChannelImportCommand(channelCmd);
  registerChannelCreateCommand(channelCmd);
  registerChannelPermissionsCommand(channelCmd);
  registerChannelRepairCommand(channelCmd);

  return channelCmd;
}
