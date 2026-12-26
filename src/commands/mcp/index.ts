import type { Command } from 'commander';
import { executeMcpServe } from './serve.ts';

export function registerMcpCommands(program: Command): void {
  const mcpCmd = program
    .command('mcp')
    .description('Run a local stdio JSON-RPC 2.0 MCP server for Claude Desktop, Cursor, or Codex')
    .option('--allow-send', 'Expose the send_message tool (disabled by default for read-only safety)')
    .option('--account <selector>', 'Default Telegram account selector (phone, @username, or display name)')
    .action(async (opts: { allowSend?: boolean; account?: string }, cmd: Command) => {
      await executeMcpServe(opts, cmd);
    });

  mcpCmd
    .command('serve')
    .description('Start the stdio MCP server explicitly')
    .option('--allow-send', 'Expose the send_message tool (disabled by default for read-only safety)')
    .option('--account <selector>', 'Default Telegram account selector (phone, @username, or display name)')
    .action(async (opts: { allowSend?: boolean; account?: string }, cmd: Command) => {
      const parentOpts = cmd.parent?.opts<{ allowSend?: boolean; account?: string }>() || {};
      await executeMcpServe(
        {
          allowSend: Boolean(opts.allowSend || parentOpts.allowSend),
          account: opts.account || parentOpts.account,
        },
        cmd
      );
    });
}
