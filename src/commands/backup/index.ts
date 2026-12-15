import type { Command } from 'commander';
import { registerBackupAuditCommand } from './audit.ts';
import { registerBackupRunCommand } from './run.ts';
import { registerBackupSyncCommand } from './sync.ts';

export function registerBackupCommands(program: Command): Command {
  const backupCmd = program
    .command('backup')
    .description('Run adaptive forwarding, protected-content relay, catch-up sync, and cursor audits');

  registerBackupRunCommand(backupCmd);
  registerBackupSyncCommand(backupCmd);
  registerBackupAuditCommand(backupCmd);

  return backupCmd;
}
