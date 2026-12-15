import type { Command } from 'commander';
import { registerAuditDbCommand } from './db.ts';
import { registerAuditLogsCommand } from './logs.ts';

export function registerAuditCommands(program: Command): void {
  const audit = program
    .command('audit')
    .description('Verify SQLite DB integrity, create snapshots, and inspect redacted diagnostic logs');

  registerAuditDbCommand(audit);
  registerAuditLogsCommand(audit);
}
