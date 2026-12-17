import type { Command } from 'commander';
import { registerGroupAddCommand } from './add.ts';
import { registerGroupCreateCommand } from './create.ts';
import { registerGroupListCommand } from './list.ts';
import { registerGroupRemoveCommand } from './remove.ts';

export function registerGroupCommands(program: Command): void {
  const groupCmd = program
    .command('group')
    .description('Create and manage reusable recipient contact groups for DM broadcasts');

  registerGroupCreateCommand(groupCmd);
  registerGroupAddCommand(groupCmd);
  registerGroupListCommand(groupCmd);
  registerGroupRemoveCommand(groupCmd);
}
