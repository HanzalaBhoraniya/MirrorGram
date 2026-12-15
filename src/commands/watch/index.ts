import type { Command } from 'commander';
import {
  attachWatchOptions,
  executeWatchAction,
  registerWatchStartCommand,
} from './start.ts';

export function registerWatchCommands(program: Command): void {
  const watchCmd = program
    .command('watch')
    .description('Watch a source channel and mirror incoming posts live in real time');

  attachWatchOptions(watchCmd).action(executeWatchAction);
  registerWatchStartCommand(watchCmd);
}
