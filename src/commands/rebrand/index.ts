import type { Command } from 'commander';
import { registerRebrandConfigCommand } from './config.ts';
import { registerRebrandPreviewCommand } from './preview.ts';
import { registerRebrandToggleCommand } from './toggle.ts';

export function registerRebrandCommands(program: Command): void {
  const rebrand = program
    .command('rebrand')
    .description('Configure entity-safe caption rebranding and custom video covers');

  registerRebrandConfigCommand(rebrand);
  registerRebrandToggleCommand(rebrand);
  registerRebrandPreviewCommand(rebrand);
}
