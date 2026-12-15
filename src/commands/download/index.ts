import type { Command } from 'commander';
import {
  attachDownloadOptions,
  executeDownloadAction,
  registerDownloadRunCommand,
} from './run.ts';

export function registerDownloadCommands(program: Command): void {
  const download = program
    .command('download')
    .description(
      'High-speed parallel local media downloader with smart filters, output templates, and opt-in multi-account swarming'
    );

  // Support `mirrorgram download [options]` directly...
  attachDownloadOptions(download).action(executeDownloadAction);

  // ...as well as `mirrorgram download run [options]`
  registerDownloadRunCommand(download);
}
