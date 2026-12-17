import type { Command } from 'commander';
import { registerInboxMuteCommand } from './mute.ts';
import { registerInboxReadCommand } from './read.ts';
import { registerInboxUnreadCommand } from './unread.ts';

export function registerInboxCommands(program: Command): void {
  const inboxCmd = program
    .command('inbox')
    .description('Triage unread chats, bulk mark read, and mute/unmute inactive dialogs');

  registerInboxUnreadCommand(inboxCmd);
  registerInboxReadCommand(inboxCmd);
  registerInboxMuteCommand(inboxCmd);
}
