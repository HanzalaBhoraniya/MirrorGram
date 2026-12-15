import type { Command } from 'commander';
import {
  attachExportOptions,
  executeExportAction,
  registerExportMembersCommand,
  registerExportRunCommand,
  type ExportCmdOptions,
} from './run.ts';

export function registerExportCommands(program: Command): void {
  const exportCmd = program
    .command('export')
    .description('Export Telegram chat history, media, and member lists (json, ndjson, md, html)');

  attachExportOptions(exportCmd).action((opts: ExportCmdOptions, cmd: Command) =>
    executeExportAction(opts, cmd, false)
  );
  registerExportRunCommand(exportCmd);
  registerExportMembersCommand(exportCmd);
}
