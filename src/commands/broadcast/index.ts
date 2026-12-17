import type { Command } from 'commander';
import { registerBroadcastHistoryCommand } from './history.ts';
import {
  attachBroadcastOptions,
  executeBroadcastRunAction,
  registerBroadcastRunCommand,
  type BroadcastRunCmdOptions,
} from './run.ts';

export function registerBroadcastCommands(program: Command): void {
  const broadcastCmd = program
    .command('broadcast')
    .description('Send paced, spintax-personalized Telegram DMs with resume & PEER_FLOOD guardrails');

  attachBroadcastOptions(broadcastCmd).action((opts: BroadcastRunCmdOptions, cmd: Command) =>
    executeBroadcastRunAction(opts, cmd)
  );

  registerBroadcastRunCommand(broadcastCmd);
  registerBroadcastHistoryCommand(broadcastCmd);
}
