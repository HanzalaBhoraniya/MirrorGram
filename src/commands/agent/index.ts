import type { Command } from 'commander';
import { executeAgentAction, type AgentCmdOptions } from './do.ts';

function attachAgentOptions(cmd: Command): Command {
  return cmd
    .option('--allow-beta', 'Allow experimental (beta) actions with mandatory dry-run preview first')
    .option('--max-turns <n>', 'Maximum clarification turns before stopping (1-20, default 8)')
    .option('--model <model>', 'Override Gemini model ID for this run')
    .option('--no-history', 'Disable saving non-sensitive prompts to local history');
}

export function registerAgentCommands(program: Command): void {
  const agentCmd = program
    .command('agent [request...]')
    .description(
      'AI Assistant (Gemini) — 2-stage router with read-only inspection, clarifying questions, plan confirmation & safe execution'
    );

  attachAgentOptions(agentCmd).action(
    async (request: string[] | undefined, opts: AgentCmdOptions, cmd: Command) => {
      await executeAgentAction(request, opts, cmd);
    }
  );
}

export function registerDoAliasCommand(program: Command): void {
  const doCmd = program
    .command('do [request...]')
    .description('Shortcut alias for `mirrorgram agent [request...]` (AI Assistant via Gemini)');

  attachAgentOptions(doCmd).action(
    async (request: string[] | undefined, opts: AgentCmdOptions, cmd: Command) => {
      await executeAgentAction(request, opts, cmd);
    }
  );
}
