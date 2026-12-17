import type { Command } from 'commander';
import { LOG_PATH, maskPhone, readRecentLogs, redactText } from '../../../server/paths.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';

export type LogLevelFilter = 'info' | 'warn' | 'error';

export interface ParsedLogEntry {
  timestamp: string | null;
  level: string;
  event: string;
  details: string;
  raw: string;
}

const RAW_PHONE_RE = /(?<!\d)\+\d{7,15}(?!\d)/g;

/**
 * Extra defensive redaction pass over log text so session strings, API hashes,
 * passwords, and raw E.164 phone numbers never appear in CLI output.
 */
export function sanitizeLogOutput(text: string): string {
  return redactText(String(text || ''))
    .replace(/"(api_hash|api_key|apiKey|session_string|password|token|secret)"\s*:\s*"[^"]*"/gi, '"$1":"<REDACTED>"')
    .replace(RAW_PHONE_RE, (phone) => maskPhone(phone));
}

export function parseStructuredLogLine(line: string): ParsedLogEntry {
  const safeLine = sanitizeLogOutput(line);
  const parts = safeLine.split(' | ');
  if (parts.length >= 4) {
    const timestamp = parts[0].trim();
    const level = parts[1].trim().toUpperCase();
    const event = parts[2].trim();
    const details = parts.slice(3).join(' | ').trim();
    return { timestamp, level, event, details, raw: safeLine };
  }
  return {
    timestamp: null,
    level: 'INFO',
    event: 'log',
    details: safeLine,
    raw: safeLine,
  };
}

function normalizeLevelFilter(raw: string | undefined): LogLevelFilter | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'info' || v === 'warn' || v === 'error') return v;
  if (v === 'warning') return 'warn';
  throw new CliExitError(`Invalid --level "${raw}". Expected info, warn, or error.`, 2);
}

interface AuditLogsCmdOptions {
  lines?: string;
  level?: string;
}

export function registerAuditLogsCommand(auditCmd: Command): void {
  auditCmd
    .command('logs')
    .description('Display redacted diagnostic logs from backup.log')
    .option('-n, --lines <n>', 'Maximum number of recent log lines to display', '50')
    .option('--level <level>', 'Filter logs by level (info | warn | error)')
    .action(async (cmdOpts: AuditLogsCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      const lineLimit = Number(cmdOpts.lines ?? '50');
      if (!Number.isInteger(lineLimit) || lineLimit < 1 || lineLimit > 2000) {
        throw new CliExitError('--lines must be an integer between 1 and 2000.', 2);
      }

      const levelFilter = normalizeLevelFilter(cmdOpts.level);

      // Read a wider tail window when filtering by level so enough matching entries are returned
      const rawLines = readRecentLogs(levelFilter ? Math.min(2000, lineLimit * 8) : lineLimit);
      let entries = rawLines.map(parseStructuredLogLine);

      if (levelFilter) {
        const target = levelFilter.toUpperCase();
        entries = entries.filter((entry) => entry.level === target);
      }
      entries = entries.slice(-lineLimit);

      const payload = {
        ok: true,
        log_path: LOG_PATH,
        level_filter: levelFilter,
        limit: lineLimit,
        count: entries.length,
        entries,
      };

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      if (entries.length === 0) {
        writeLog(
          globalOpts,
          'info',
          levelFilter
            ? `No ${levelFilter.toUpperCase()} log entries found in ${c.dim(LOG_PATH)}.`
            : `No diagnostic log entries found in ${c.dim(LOG_PATH)}.`
        );
        return;
      }

      for (const entry of entries) {
        const lvlColor =
          entry.level === 'ERROR'
            ? c.red
            : entry.level === 'WARN'
              ? c.yellow
              : c.cyan;
        if (entry.timestamp) {
          process.stdout.write(
            `${c.dim(entry.timestamp)} ${lvlColor(entry.level.padEnd(5))} ${c.bold(entry.event)} ${entry.details}\n`
          );
        } else {
          process.stdout.write(`${entry.raw}\n`);
        }
      }
    });
}
