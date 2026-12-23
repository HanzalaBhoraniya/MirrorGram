import type { Command } from 'commander';
import { executeAgentAction, type AgentCmdOptions } from './do.ts';

function attachAgentOptions(cmd: Command): Command {
  return cmd
    .option('--max-turns <n>', 'Maximum clarification turns before stopping (1-20, default 6)')
    .option('--provider <name>', 'Override AI provider for this run (gemini, groq, openrouter, ollama, custom)')
    .option('--model <model>', 'Override AI model ID for this run');
}

export function registerAgentCommands(program: Command): void {
  const agentCmd = program
    .command('agent [request...]')
    .description(
      'BYOK Smart Employee Mode — inspect real state, ask clarifying questions, confirm a plan, and run MirrorGram safely'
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
    .description('Shortcut alias for `mirrorgram agent [request...]` (BYOK Smart Employee Mode)');

  attachAgentOptions(doCmd).action(
    async (request: string[] | undefined, opts: AgentCmdOptions, cmd: Command) => {
      await executeAgentAction(request, opts, cmd);
    }
  );
}
