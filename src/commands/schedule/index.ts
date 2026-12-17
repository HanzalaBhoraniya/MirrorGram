import type { Command } from 'commander';
import { registerScheduleAddCommand } from './add.ts';
import { registerScheduleListCommand } from './list.ts';
import { registerScheduleNoteCommand, registerTopLevelNoteCommand } from './note.ts';
import { registerScheduleRemoveCommand } from './remove.ts';

export function registerScheduleCommands(program: Command): void {
  const scheduleCmd = program
    .command('schedule')
    .description('Schedule server-side Telegram messages, manage queued items, and save quick notes');

  registerScheduleAddCommand(scheduleCmd);
  registerScheduleListCommand(scheduleCmd);
  registerScheduleRemoveCommand(scheduleCmd);
  registerScheduleNoteCommand(scheduleCmd);

  registerTopLevelNoteCommand(program);
}
