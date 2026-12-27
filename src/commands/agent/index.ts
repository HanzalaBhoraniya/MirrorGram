import { Option, type Command } from 'commander';
import { executeAgentAction, type AgentCmdOptions } from './do.ts';

function attachAgentOptions(cmd: Command): Command {
  return cmd
    .addOption(new Option('--allow-beta').hideHelp())
    .option('--account <selector>', 'Default Telegram account (name, @username, or phone) for this request')
    .option('--mode <mode>', 'Permission mode for this run (ask, smart, or turbo)')
    .option('--turbo', 'Shortcut for --mode turbo (run actions without confirmation prompts)')
    .option('--max-turns <n>', 'Maximum clarification turns (1-20, default 12; per-turn budget caps at 6 AI calls / 15k tok)')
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
