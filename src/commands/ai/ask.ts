import type { Command } from 'commander';
import { callAiChat, estimateTokenCount, resolveAiConfig, type FetchLike } from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import { resolveChannelTarget } from '../../core/resolver.ts';
import type { AiSearchHitDTO } from '../../types.ts';

interface AiAskCmdOptions {
  source?: string;
  topK?: string;
  aiModel?: string;
}

export function buildGroundedAskPrompt(
  question: string,
  hits: AiSearchHitDTO[]
): { system: string; user: string; citationsText: string } {
  const blocks: string[] = [];
  const citationLines: string[] = [];

  hits.forEach((hit, idx) => {
    const n = idx + 1;
    const chatLabel = hit.chat_title || hit.chat_id;
    const dateLabel = hit.date_iso.slice(0, 19).replace('T', ' ');
    const sender = hit.sender_name || 'Unknown';
    const refLink = hit.link ? ` | ${hit.link}` : '';
    blocks.push(
      `[${n}] Chat: ${chatLabel} | Msg #${hit.msg_id} | Date: ${dateLabel} | Sender: ${sender}${refLink}\n${hit.text_content}`
    );
    citationLines.push(
      `[${n}] ${chatLabel} #${hit.msg_id} (${dateLabel}) — ${sender}${hit.link ? ` (${hit.link})` : ''}`
    );
  });

  return {
    system:
      'You are an archive research assistant for MirrorGram. Answer the question strictly using ONLY the provided message and transcript excerpts. ' +
      'If the excerpts do not contain enough information, state clearly what is missing without guessing. ' +
      'Cite supporting evidence inline using [1], [2] and message IDs like #123.',
    user: `Question: ${question}\n\nRetrieved Archive Excerpts:\n\n${blocks.join('\n\n---\n\n')}`,
    citationsText: citationLines.join('\n'),
  };
}

export async function answerArchiveQuestion(params: {
  question: string;
  chatId?: string;
  topK?: number;
  dryRun?: boolean;
  fetchImpl?: FetchLike;
  model?: string;
  configPath?: string;
  ignoreConfig?: boolean;
}): Promise<{
  ok: true;
  found: boolean;
  question: string;
  answer: string;
  citations: AiSearchHitDTO[];
  estimatedInputTokens: number;
  fts5Enabled: boolean;
  provider?: string;
  model?: string;
}> {
  const hits = db.searchAiArchive(params.question, {
    chatId: params.chatId,
    limit: params.topK ?? 12,
  });
  const stats = db.getAiArchiveStats(params.chatId);

  if (hits.length === 0) {
    return {
      ok: true,
      found: false,
      question: params.question,
      answer:
        stats.indexed_messages + stats.transcripts === 0
          ? 'No indexed messages or transcripts found yet. Run `mirrorgram ai index -s <channel>` or `mirrorgram ai transcribe -s <channel>` first.'
          : `No matching record found in the local archive (${stats.indexed_messages} messages, ${stats.transcripts} transcripts) for "${params.question}".`,
      citations: [],
      estimatedInputTokens: 0,
      fts5Enabled: stats.fts5_enabled,
    };
  }

  const prompt = buildGroundedAskPrompt(params.question, hits);
  const estimatedInputTokens = estimateTokenCount(`${prompt.system}\n${prompt.user}`);

  if (params.dryRun) {
    return {
      ok: true,
      found: true,
      question: params.question,
      answer: `[dry-run] Found ${hits.length} matching excerpt(s) (~${estimatedInputTokens} estimated input tokens).`,
      citations: hits,
      estimatedInputTokens,
      fts5Enabled: stats.fts5_enabled,
    };
  }

  const aiConfig = resolveAiConfig({
    model: params.model,
    configPath: params.configPath,
    ignoreConfig: params.ignoreConfig,
  });

  const res = await callAiChat({
    config: aiConfig,
    fetchImpl: params.fetchImpl,
    taskType: 'ask',
    temperature: 0.1,
    maxTokens: 1000,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ],
  });

  return {
    ok: true,
    found: true,
    question: params.question,
    answer: res.text,
    citations: hits,
    estimatedInputTokens,
    fts5Enabled: stats.fts5_enabled,
    provider: res.provider,
    model: res.model,
  };
}

export function registerAiAskCommand(aiCmd: Command): void {
  aiCmd
    .command('ask <question...>')
    .description('Ask natural-language questions over locally indexed messages & transcripts with citations')
    .option('-s, --source <channel>', 'Restrict search to a specific saved channel or chat')
    .option('--top-k <n>', 'Maximum retrieved excerpts to pass to AI', '12')
    .option('--ai-model <model>', 'Override Gemini model ID')
    .action(async (questionParts: string[], cmdOpts: AiAskCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const question = questionParts.join(' ').trim();
      if (!question) {
        throw new CliExitError('Question cannot be empty.', 2);
      }

      const topK = Number(cmdOpts.topK || '12');
      if (!Number.isInteger(topK) || topK <= 0 || topK > 50) {
        throw new CliExitError(`Invalid --top-k "${cmdOpts.topK}". Expected 1..50.`, 2);
      }

      await initializeCoreStorage();

      let chatIdFilter: string | undefined;
      if (cmdOpts.source) {
        const resolved = resolveChannelTarget(cmdOpts.source);
        if (resolved.matched) {
          chatIdFilter = String(resolved.channel.channel_id);
        } else if (resolved.parsed.kind === 'id') {
          chatIdFilter = String(resolved.parsed.markedId);
        } else {
          chatIdFilter = cmdOpts.source.trim();
        }
      }

      const result = await withSpinner(
        globalOpts.dryRun ? 'Searching local archive...' : 'Searching archive & asking Gemini...',
        () =>
          answerArchiveQuestion({
            question,
            chatId: chatIdFilter,
            topK,
            dryRun: globalOpts.dryRun,
            model: cmdOpts.aiModel,
            configPath: globalOpts.configPath,
            ignoreConfig: globalOpts.ignoreConfig,
          }),
        { json: globalOpts.json, color: globalOpts.color, delayMs: 80 }
      );

      if (globalOpts.json) {
        emitJson(result);
        return;
      }

      if (!result.found) {
        writeLog(globalOpts, 'warn', result.answer);
        return;
      }

      process.stdout.write(`\n${c.bold(c.cyan('Answer'))}${
        result.provider ? c.dim(` (${result.provider}/${result.model})`) : ''
      }:\n${result.answer}\n\n${c.bold('Citations:')}\n`);

      result.citations.forEach((hit, idx) => {
        const dateShort = hit.date_iso.slice(0, 10);
        const linkPart = hit.link ? ` | ${c.dim(hit.link)}` : '';
        process.stdout.write(
          `  [${idx + 1}] ${c.cyan(hit.chat_title || hit.chat_id)} #${hit.msg_id} (${dateShort}) — ${
            hit.sender_name || 'Unknown'
          }${linkPart}\n`
        );
      });
    });
}
