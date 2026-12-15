import * as p from '@clack/prompts';
import { db, normalizeChannelId } from '../../server/db.ts';
import type { ChannelDTO } from '../types.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  type GlobalCliOptions,
} from './output.ts';

export type ChannelRoleFilter = 'source' | 'destination';

export type ParsedChannelInput =
  | { kind: 'id'; markedId: number; messageId?: number; raw: string }
  | { kind: 'invite'; hash: string; raw: string }
  | { kind: 'username'; username: string; slug: string; messageId?: number; raw: string }
  | { kind: 'query'; query: string; raw: string };

export type ChannelMatchKind =
  | 'exact_id'
  | 'exact_username'
  | 'exact_title'
  | 'prefix_title'
  | 'substring_title'
  | 'fuzzy_title';

export type ResolvedChannelResult =
  | {
      matched: true;
      ambiguous: false;
      channel: ChannelDTO;
      matchKind: ChannelMatchKind;
      messageId?: number;
      parsed: ParsedChannelInput;
    }
  | {
      matched: false;
      ambiguous: true;
      candidates: ChannelDTO[];
      messageId?: number;
      parsed: ParsedChannelInput;
    }
  | {
      matched: false;
      ambiguous: false;
      externalLocator: string | null;
      messageId?: number;
      parsed: ParsedChannelInput;
    };

export function normalizeRoleFilter(raw: string | undefined): ChannelRoleFilter | undefined {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'source' || v === 'src') return 'source';
  if (v === 'dest' || v === 'destination' || v === 'dst') return 'destination';
  throw new CliExitError(`Invalid role "${raw}". Expected "source" or "dest".`, 2);
}

/**
 * Parses a channel flag value:
 * - Marked IDs (`-1002343159658`) or raw positive IDs (`2343159658`)
 * - Private post/channel links (`https://t.me/c/2343159658/42`)
 * - Invite links (`https://t.me/+hash`, `https://t.me/joinchat/hash`)
 * - Public links (`https://t.me/mychannel/42`, `https://t.me/s/mychannel/42`) or `@username`
 * - Arbitrary fuzzy title query
 */
export function parseChannelInput(rawInput: string): ParsedChannelInput {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { kind: 'query', query: '', raw: '' };
  }

  // 1. Direct numeric marked or positive raw channel ID
  const numeric = normalizeChannelId(raw);
  if (numeric !== null) {
    return { kind: 'id', markedId: numeric, raw };
  }

  // 2. Private channel / post link: https://t.me/c/<rawId>(/<msgId>)?
  const cLink = raw.match(
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/c\/(\d+)(?:\/(\d+))?(?:[/?#].*)?$/i
  );
  if (cLink) {
    const markedId = normalizeChannelId(cLink[1]);
    if (markedId !== null) {
      const msgId = cLink[2] ? Number(cLink[2]) : undefined;
      return {
        kind: 'id',
        markedId,
        messageId: msgId && Number.isInteger(msgId) && msgId > 0 ? msgId : undefined,
        raw,
      };
    }
  }

  // 3. Invite links: https://t.me/+hash, https://t.me/joinchat/hash, or +hash
  const invite = raw.match(
    /^(?:(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:\+|joinchat\/)|\+)([A-Za-z0-9_-]+)(?:[/?#].*)?$/i
  );
  if (invite) {
    return { kind: 'invite', hash: invite[1], raw };
  }

  // 4. Public t.me links (with optional /s/ and optional /<msgId>)
  const publicLink = raw.match(
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?([A-Za-z0-9_]{3,})(?:\/(\d+))?(?:[/?#].*)?$/i
  );
  if (publicLink) {
    const slug = publicLink[1];
    const msgId = publicLink[2] ? Number(publicLink[2]) : undefined;
    return {
      kind: 'username',
      username: `@${slug}`,
      slug,
      messageId: msgId && Number.isInteger(msgId) && msgId > 0 ? msgId : undefined,
      raw,
    };
  }

  // 5. Explicit @username
  const atUser = raw.match(/^@+([A-Za-z0-9_]{3,})$/);
  if (atUser) {
    const slug = atUser[1];
    return { kind: 'username', username: `@${slug}`, slug, raw };
  }

  // 6. Fuzzy title search query
  return { kind: 'query', query: raw, raw };
}

function normalizeForFuzzy(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function fuzzyTitleScore(query: string, title: string): number {
  const qNorm = normalizeForFuzzy(query);
  const tNorm = normalizeForFuzzy(title);
  if (!qNorm || !tNorm) return 0;

  if (tNorm === qNorm) return 1000;
  if (tNorm.startsWith(qNorm)) return 850 - Math.min(200, tNorm.length - qNorm.length);
  if (tNorm.includes(qNorm)) return 700 - Math.min(200, tNorm.indexOf(qNorm) * 5);

  const qTokens = qNorm.split(/\s+/).filter(Boolean);
  const tTokens = tNorm.split(/\s+/).filter(Boolean);
  if (qTokens.length > 0 && tTokens.length > 0) {
    let matchedTokens = 0;
    let prefixBonus = 0;
    for (const qt of qTokens) {
      if (tTokens.some((tt) => tt === qt)) {
        matchedTokens++;
        prefixBonus += 20;
      } else if (tTokens.some((tt) => tt.startsWith(qt))) {
        matchedTokens++;
        prefixBonus += 10;
      } else if (tTokens.some((tt) => tt.includes(qt))) {
        matchedTokens++;
      }
    }
    if (matchedTokens === qTokens.length) {
      return 500 + prefixBonus - Math.min(100, tNorm.length - qNorm.length);
    }
  }

  // Ordered subsequence check (e.g. "mvarch" -> "movies archive")
  const qCompact = qNorm.replace(/\s+/g, '');
  const tCompact = tNorm.replace(/\s+/g, '');
  if (qCompact.length >= 2) {
    let qi = 0;
    let consecutive = 0;
    let maxConsecutive = 0;
    for (let ti = 0; ti < tCompact.length && qi < qCompact.length; ti++) {
      if (tCompact[ti] === qCompact[qi]) {
        qi++;
        consecutive++;
        if (consecutive > maxConsecutive) maxConsecutive = consecutive;
      } else {
        consecutive = 0;
      }
    }
    if (qi === qCompact.length) {
      return 250 + maxConsecutive * 25 - Math.min(120, tCompact.length - qCompact.length);
    }
  }

  return 0;
}

/**
 * Resolves a channel specifier against saved channels in `tele_manager.db`
 * (or an injected `channels` array for unit tests).
 */
export function resolveChannelTarget(
  input: string,
  options: {
    role?: ChannelRoleFilter;
    channels?: ChannelDTO[];
  } = {}
): ResolvedChannelResult {
  const parsed = parseChannelInput(input);
  const messageId = 'messageId' in parsed ? parsed.messageId : undefined;
  const allChannels = options.channels ?? db.listChannelsDTO();
  const pool = options.role
    ? allChannels.filter((c) => c.channel_type === options.role)
    : allChannels;

  // 1. Exact ID match
  if (parsed.kind === 'id') {
    const idStr = String(parsed.markedId);
    const idMatches = pool.filter((c) => String(c.channel_id) === idStr);
    if (idMatches.length === 1) {
      return { matched: true, ambiguous: false, channel: idMatches[0], matchKind: 'exact_id', messageId, parsed };
    }
    if (idMatches.length > 1) {
      return { matched: false, ambiguous: true, candidates: idMatches, messageId, parsed };
    }
    return {
      matched: false,
      ambiguous: false,
      externalLocator: idStr,
      messageId,
      parsed,
    };
  }

  // 2. Exact @username match
  if (parsed.kind === 'username') {
    const targetSlug = parsed.slug.toLowerCase();
    const userMatches = pool.filter(
      (c) => (c.username || '').replace(/^@+/, '').toLowerCase() === targetSlug
    );
    if (userMatches.length === 1) {
      return {
        matched: true,
        ambiguous: false,
        channel: userMatches[0],
        matchKind: 'exact_username',
        messageId,
        parsed,
      };
    }
    if (userMatches.length > 1) {
      return { matched: false, ambiguous: true, candidates: userMatches, messageId, parsed };
    }
    return {
      matched: false,
      ambiguous: false,
      externalLocator: parsed.username,
      messageId,
      parsed,
    };
  }

  // 3. Invite link (external locator)
  if (parsed.kind === 'invite') {
    return {
      matched: false,
      ambiguous: false,
      externalLocator: `https://t.me/+${parsed.hash}`,
      parsed,
    };
  }

  // 4. Title / fuzzy matching against saved channels
  const query = parsed.query.trim();
  if (!query) {
    return { matched: false, ambiguous: false, externalLocator: null, parsed };
  }

  const lowerQ = query.toLowerCase();

  // Exact title match
  const exactTitles = pool.filter((c) => c.title.trim().toLowerCase() === lowerQ);
  if (exactTitles.length === 1) {
    return { matched: true, ambiguous: false, channel: exactTitles[0], matchKind: 'exact_title', parsed };
  }
  if (exactTitles.length > 1) {
    return { matched: false, ambiguous: true, candidates: exactTitles, parsed };
  }

  // Also check bare username without @ in query
  const bareSlug = lowerQ.replace(/^@+/, '');
  const bareUserMatches = pool.filter(
    (c) => (c.username || '').replace(/^@+/, '').toLowerCase() === bareSlug && bareSlug.length >= 3
  );
  if (bareUserMatches.length === 1) {
    return {
      matched: true,
      ambiguous: false,
      channel: bareUserMatches[0],
      matchKind: 'exact_username',
      parsed,
    };
  }

  // Prefix / substring / fuzzy scoring
  const scored = pool
    .map((channel) => ({ channel, score: fuzzyTitleScore(query, channel.title) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return { matched: false, ambiguous: false, externalLocator: null, parsed };
  }

  const topScore = scored[0].score;
  const tiedTop = scored.filter((entry) => entry.score >= topScore - 15);
  if (tiedTop.length > 1) {
    return {
      matched: false,
      ambiguous: true,
      candidates: tiedTop.map((e) => e.channel),
      parsed,
    };
  }

  const best = scored[0];
  const matchKind: ChannelMatchKind =
    best.score >= 750 ? 'prefix_title' : best.score >= 550 ? 'substring_title' : 'fuzzy_title';

  return {
    matched: true,
    ambiguous: false,
    channel: best.channel,
    matchKind,
    parsed,
  };
}

export function formatChannelChoiceLabel(ch: ChannelDTO): string {
  const roleTag = ch.channel_type === 'source' ? 'SOURCE' : 'DEST';
  const handle = ch.username ? ` @${ch.username.replace(/^@+/, '')}` : '';
  return `${ch.title} [${roleTag}] (${ch.channel_id}${handle})`;
}

/**
 * Prompts the user to pick a saved channel from `tele_manager.db` when a required
 * channel flag was omitted (or when a fuzzy query was ambiguous).
 */
export async function promptSelectChannel(options: {
  message?: string;
  role?: ChannelRoleFilter;
  channels?: ChannelDTO[];
  globalOpts: GlobalCliOptions;
}): Promise<ChannelDTO> {
  const all = options.channels ?? db.listChannelsDTO();
  const list = options.role ? all.filter((c) => c.channel_type === options.role) : all;

  if (list.length === 0) {
    throw new CliExitError(
      options.role
        ? `No saved ${options.role} channels found in tele_manager.db. Import or add a channel first.`
        : 'No saved channels found in tele_manager.db. Import or add a channel first.'
    );
  }

  if (!canPromptInteractively(options.globalOpts)) {
    throw new CliExitError(
      'A channel argument is required in non-interactive mode (pass a channel ID, @username, t.me link, or title).',
      2
    );
  }

  const chosen = await p.select({
    message: options.message || 'Select a channel',
    options: list.map((ch) => ({
      value: `${ch.channel_type}:${ch.channel_id}`,
      label: formatChannelChoiceLabel(ch),
      hint: ch.is_list ? 'list channel' : undefined,
    })),
  });

  if (p.isCancel(chosen)) {
    throw new CliCancelledError();
  }

  const [role, id] = String(chosen).split(':');
  const match = list.find((c) => c.channel_type === role && String(c.channel_id) === id);
  if (!match) {
    throw new CliExitError('Selected channel could not be loaded.');
  }
  return match;
}

/**
 * Resolves an optional channel input, falling back to interactive selection when
 * omitted or ambiguous (unless `--yes` / non-interactive mode is active).
 */
export async function resolveOrPromptSavedChannel(
  input: string | undefined,
  options: {
    message?: string;
    role?: ChannelRoleFilter;
    globalOpts: GlobalCliOptions;
  }
): Promise<{ channel: ChannelDTO; messageId?: number }> {
  if (!input || !input.trim()) {
    const channel = await promptSelectChannel(options);
    return { channel };
  }

  const res = resolveChannelTarget(input, { role: options.role });
  if (res.matched) {
    return { channel: res.channel, messageId: res.messageId };
  }

  if (res.ambiguous) {
    if (canPromptInteractively(options.globalOpts)) {
      const channel = await promptSelectChannel({
        message: `Multiple channels match "${input}". Choose one:`,
        channels: res.candidates,
        globalOpts: options.globalOpts,
      });
      return { channel, messageId: res.messageId };
    }
    const listing = res.candidates.map((c) => `  - ${formatChannelChoiceLabel(c)}`).join('\n');
    throw new CliExitError(
      `Channel "${input}" is ambiguous. Matching channels:\n${listing}\nSpecify an exact -100... ID or @username.`,
      2
    );
  }

  throw new CliExitError(
    `No saved channel matching "${input}" was found in tele_manager.db. Run \`mirrorgram channel list\` to inspect saved channels.`
  );
}
