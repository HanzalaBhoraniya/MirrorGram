import type { Command } from 'commander';
import { Api } from 'telegram';
import { ensureConnected, toBigIntArg } from '../../../server/telegramClient.ts';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import { resolveCliActiveAccount } from '../../core/qol.ts';
import { resolveChannelTarget, resolveOrPromptSavedChannel } from '../../core/resolver.ts';

interface LaunchCheckCmdOptions {
  channel?: string;
  account?: string;
}

export interface GroupRuleSignals {
  noLinks: boolean;
  noPromo: boolean;
  englishOnly: boolean;
  noForwards: boolean;
  verificationOrRulesGate: boolean;
  mentionsCasOrFederation: boolean;
  matchedKeywords: string[];
}

export interface DetectedModBot {
  username: string;
  botName: string;
  category: 'captcha' | 'anti_spam' | 'cas' | 'moderation';
  riskNote: string;
}

const KNOWN_MOD_BOTS: Record<
  string,
  { botName: string; category: DetectedModBot['category']; riskNote: string }
> = {
  missrose_bot: {
    botName: 'Rose (MissRose_bot)',
    category: 'moderation',
    riskNote: 'Rule filters, federation bans, warn/mute triggers, and welcome CAPTCHAs',
  },
  combot: {
    botName: 'Combot',
    category: 'cas',
    riskNote: 'Combot Anti-Spam (CAS) auto-ban & heuristic spam filter',
  },
  shieldy_bot: {
    botName: 'Shieldy',
    category: 'captcha',
    riskNote: 'New-joiner CAPTCHA verification required before posting',
  },
  grouphelpbot: {
    botName: 'Group Help Bot',
    category: 'moderation',
    riskNote: 'Strict link/media deletion, flood locks, and rule enforcement',
  },
  tg_spam_bot: {
    botName: 'TG Spam Bot',
    category: 'anti_spam',
    riskNote: 'Automated promotional spam & forward detector',
  },
  groupwardbot: {
    botName: 'GroupWard Bot',
    category: 'anti_spam',
    riskNote: 'Automated link & forward blocking',
  },
  lolsbot: {
    botName: 'LOLS Anti-Spam',
    category: 'anti_spam',
    riskNote: 'Cross-group spammer blacklist checking',
  },
  antispambot: {
    botName: 'AntiSpam Bot',
    category: 'anti_spam',
    riskNote: 'Link/promo deletion and auto-ban',
  },
  watchdogs_robot: {
    botName: 'Watchdogs Bot',
    category: 'moderation',
    riskNote: 'Blacklist & flood protection',
  },
};

export function extractRuleFlagsFromText(aboutText: string, pinnedText: string): GroupRuleSignals {
  const combined = `${aboutText || ''}\n${pinnedText || ''}`;
  const matchedKeywords: string[] = [];

  const rules: Array<[keyof Omit<GroupRuleSignals, 'matchedKeywords'>, RegExp, string]> = [
    ['noLinks', /\b(no\s+(?:[^.\n]{0,30}\s+or\s+)?links?|links?\s+(?:not\s+allowed|forbidden|banned|prohibited)|no\s+urls?|url\s+filter)\b/i, 'no-links'],
    ['noPromo', /\b(no\s+(?:[^.\n]{0,30}\s+or\s+)?(?:self[-\s]?promo(?:tion)?|advertising|ads|shill(?:ing)?|spam)|(?:self[-\s]?promo(?:tion)?|advertising|ads)\s+(?:not\s+allowed|banned|prohibited))\b/i, 'no-promo'],
    ['englishOnly', /\b(english\s+only|only\s+english|post\s+in\s+english)\b/i, 'english-only'],
    ['noForwards', /\b(no\s+(?:[^.\n]{0,30}\s+or\s+)?forward(?:s|ing)?|forward(?:s|ing)?\s+(?:blocked|not\s+allowed))\b/i, 'no-forwards'],
    ['verificationOrRulesGate', /\b((?:read|check)\s+(?:the\s+)?(?:pinned|rules)|verify\s+(?:first|before\s+posting)|captcha)\b/i, 'rules-gate'],
    ['mentionsCasOrFederation', /\b(cas\s+ban|fedban|federation\s+ban|combot\s+anti-spam)\b/i, 'cas-fedban'],
  ];

  const out: GroupRuleSignals = {
    noLinks: false,
    noPromo: false,
    englishOnly: false,
    noForwards: false,
    verificationOrRulesGate: false,
    mentionsCasOrFederation: false,
    matchedKeywords,
  };

  for (const [key, re, label] of rules) {
    if (re.test(combined)) {
      out[key] = true;
      matchedKeywords.push(label);
    }
  }
  return out;
}

export function detectModerationBots(
  users: Array<{ username?: string | null; firstName?: string | null; bot?: boolean }>
): { modBots: DetectedModBot[]; totalVisibleBots: number } {
  const modBots: DetectedModBot[] = [];
  let totalVisibleBots = 0;

  for (const u of users) {
    const uname = String(u.username || '').replace(/^@/, '').trim();
    const lower = uname.toLowerCase();
    const isKnown = Boolean(lower && KNOWN_MOD_BOTS[lower]);
    if (u.bot || isKnown) {
      totalVisibleBots++;
    }
    if (isKnown) {
      const info = KNOWN_MOD_BOTS[lower];
      modBots.push({
        username: `@${uname}`,
        botName: info.botName,
        category: info.category,
        riskNote: info.riskNote,
      });
    }
  }

  return { modBots, totalVisibleBots };
}

export function extractDefaultMemberPermissions(
  rights: Record<string, unknown> | null | undefined
): {
  send_messages: boolean;
  send_media: boolean;
  send_photos: boolean;
  send_videos: boolean;
  embed_links: boolean;
  send_polls: boolean;
  send_stickers: boolean;
} {
  const r = rights || {};
  const sendMessages = !Boolean(r.sendMessages);
  const sendMedia = sendMessages && !Boolean(r.sendMedia);
  return {
    send_messages: sendMessages,
    send_media: sendMedia,
    send_photos: sendMedia && !Boolean(r.sendPhotos),
    send_videos: sendMedia && !Boolean(r.sendVideos),
    embed_links: sendMessages && !Boolean(r.embedLinks),
    send_polls: sendMessages && !Boolean(r.sendPolls),
    send_stickers: sendMessages && !Boolean(r.sendStickers),
  };
}

export function registerLaunchCheckCommand(launchCmd: Command): void {
  launchCmd
    .command('check')
    .description('Inspect group slowmode, default permissions, hidden member list, rule keywords & moderation bots')
    .option('-c, --channel <group>', 'Target Telegram group or channel (@username, t.me link, ID, or fuzzy title)')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: LaunchCheckCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      const targetRaw = cmdOpts.channel?.trim();
      if (!targetRaw && !interactive) {
        throw new CliExitError('Provide a target group with `-c, --channel <group>`.', 2);
      }

      if (globalOpts.dryRun) {
        const parsed = targetRaw ? resolveChannelTarget(targetRaw) : null;
        const payload = {
          ok: true,
          dry_run: true,
          command: 'launch check',
          target: targetRaw || '(interactive prompt)',
          matched_saved_channel: parsed?.matched ? parsed.channel.title : null,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would inspect group preflight signals for "${
              parsed?.matched ? parsed.channel.title : targetRaw || '(interactive)'
            }".`
          );
        }
        return;
      }

      let locator = targetRaw;
      let savedTitle: string | null = null;
      if (!locator) {
        const picked = await resolveOrPromptSavedChannel(undefined, {
          message: 'Select a saved group/channel to preflight-check:',
          globalOpts,
        });
        locator = String(picked.channel.channel_id);
        savedTitle = picked.channel.title;
      } else {
        const savedCheck = resolveChannelTarget(locator);
        if (savedCheck.matched) {
          locator = String(savedCheck.channel.channel_id);
          savedTitle = savedCheck.channel.title;
        }
      }

      const activeAccount = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account to inspect group rules:'
      );
      const { client } = await withSpinner(
        `Connecting to Telegram to inspect "${savedTitle || locator}"...`,
        () => connectAccountClient(activeAccount),
        { json: globalOpts.json, color: globalOpts.color }
      );

      try {
        await ensureConnected(client);

        const entity = await withSpinner(
          `Resolving group entity "${savedTitle || locator}"...`,
          () =>
            /^-?\d+$/.test(locator!)
              ? client.getEntity(toBigIntArg(locator!) as never)
              : client.getEntity(locator!),
          { json: globalOpts.json, color: globalOpts.color }
        );

        const isChannel = entity instanceof Api.Channel;
        const isBasicGroup = entity instanceof Api.Chat;
        if (!isChannel && !isBasicGroup) {
          throw new CliExitError('Target entity is a user/bot, not a Telegram group or channel.', 2);
        }

        const title = String((entity as { title?: string }).title || savedTitle || locator);
        const username = (entity as { username?: string }).username
          ? `@${(entity as { username?: string }).username}`
          : null;
        const chatType = isChannel
          ? entity.megagroup
            ? 'supergroup'
            : 'broadcast_channel'
          : 'legacy_group';

        let about = '';
        let slowmodeSeconds = 0;
        let participantsCount: number | null = null;
        let pinnedMsgId: number | null = null;
        let participantsHidden = false;
        let visibleUsers: Array<{ username?: string; firstName?: string; bot?: boolean }> = [];

        if (isChannel) {
          const fullRes = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
          const fullChat = fullRes.fullChat as Api.ChannelFull & {
            slowmodeSeconds?: number;
            participantsHidden?: boolean;
          };
          about = String(fullChat.about || '');
          slowmodeSeconds = Number(fullChat.slowmodeSeconds || 0);
          participantsCount =
            typeof fullChat.participantsCount === 'number' ? fullChat.participantsCount : null;
          pinnedMsgId = typeof fullChat.pinnedMsgId === 'number' ? fullChat.pinnedMsgId : null;
          participantsHidden = Boolean(fullChat.participantsHidden);

          try {
            const members = await client.getParticipants(entity, { limit: 200 });
            visibleUsers = members.map((u) => ({
              username: u.username ?? undefined,
              firstName: u.firstName ?? undefined,
              bot: Boolean(u.bot),
            }));
          } catch {
            participantsHidden = true;
          }
        } else {
          const fullRes = await client.invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
          const fullChat = fullRes.fullChat as Api.ChatFull;
          about = String(fullChat.about || '');
          pinnedMsgId = typeof fullChat.pinnedMsgId === 'number' ? fullChat.pinnedMsgId : null;
          visibleUsers = (fullRes.users || [])
            .filter((u): u is Api.User => u instanceof Api.User)
            .map((u) => ({
              username: u.username ?? undefined,
              firstName: u.firstName ?? undefined,
              bot: Boolean(u.bot),
            }));
          participantsCount = visibleUsers.length;
        }

        let pinnedText = '';
        if (pinnedMsgId) {
          try {
            const pinnedMsgs = await client.getMessages(entity, { ids: [pinnedMsgId] });
            const pMsg = pinnedMsgs[0];
            if (pMsg instanceof Api.Message && pMsg.message) {
              pinnedText = String(pMsg.message);
            }
          } catch {
            // Ignore unreadable pinned message
          }
        }

        const defaultPerms = extractDefaultMemberPermissions(
          (entity as { defaultBannedRights?: Record<string, unknown> }).defaultBannedRights
        );
        const ruleSignals = extractRuleFlagsFromText(about, pinnedText);
        const botReport = detectModerationBots(visibleUsers);
        const casBanRisk =
          ruleSignals.mentionsCasOrFederation ||
          botReport.modBots.some((b) => b.category === 'cas');

        const advisories: string[] = [];
        if (!defaultPerms.send_messages) advisories.push('Members cannot send messages (read-only / muted).');
        if (!defaultPerms.embed_links) advisories.push('Link previews / embedded links are disabled by default.');
        if (!defaultPerms.send_media) advisories.push('Media uploads are restricted for normal members.');
        if (slowmodeSeconds > 0) advisories.push(`Slowmode active: 1 message per ${slowmodeSeconds}s.`);
        if (participantsHidden) advisories.push('Participant list is hidden from regular members.');
        if (ruleSignals.noLinks) advisories.push('Rules mention NO LINKS / URL filtering.');
        if (ruleSignals.noPromo) advisories.push('Rules prohibit self-promotion / advertising.');
        if (ruleSignals.englishOnly) advisories.push('Rules specify English-only posting.');
        if (botReport.modBots.length > 0) {
          advisories.push(
            `Detected moderation bots: ${botReport.modBots.map((b) => b.username).join(', ')}.`
          );
        }
        if (casBanRisk) {
          advisories.push('CAS / Federation anti-spam protection is active — avoid unsolicited promo.');
        }

        const readiness = !defaultPerms.send_messages
          ? 'restricted'
          : advisories.length > 0
            ? 'caution'
            : 'clear';

        const report = {
          ok: true,
          title,
          username,
          type: chatType,
          members_count: participantsCount,
          participants_hidden: participantsHidden,
          slowmode_seconds: slowmodeSeconds,
          noforwards: Boolean((entity as { noforwards?: boolean }).noforwards),
          join_to_send: Boolean((entity as { joinToSend?: boolean }).joinToSend),
          join_request: Boolean((entity as { joinRequest?: boolean }).joinRequest),
          default_permissions: defaultPerms,
          rule_signals: ruleSignals,
          moderation_bots: botReport.modBots,
          total_visible_bots: botReport.totalVisibleBots,
          cas_ban_risk: casBanRisk,
          readiness,
          advisories,
          about_preview: about ? about.slice(0, 300) : null,
          pinned_preview: pinnedText ? pinnedText.slice(0, 300) : null,
        };

        if (globalOpts.json) {
          emitJson(report);
          return;
        }

        const badge =
          readiness === 'clear'
            ? c.green('CLEAR')
            : readiness === 'caution'
              ? c.yellow('CAUTION')
              : c.red('RESTRICTED');

        process.stdout.write(`\n${c.bold(c.cyan('Launch Preflight Check'))} — ${c.bold(title)} [${badge}]\n`);
        process.stdout.write(
          `Type: ${chatType}${username ? ` (${username})` : ''} | Members: ${
            participantsCount ?? 'unknown'
          }${participantsHidden ? ' (list hidden)' : ''} | Slowmode: ${slowmodeSeconds}s\n`
        );
        process.stdout.write(
          `Default Permissions: text=${defaultPerms.send_messages ? 'yes' : 'no'}, media=${
            defaultPerms.send_media ? 'yes' : 'no'
          }, links=${defaultPerms.embed_links ? 'yes' : 'no'}, polls=${
            defaultPerms.send_polls ? 'yes' : 'no'
          }\n`
        );
        if (ruleSignals.matchedKeywords.length > 0) {
          process.stdout.write(`Detected Rule Keywords: ${ruleSignals.matchedKeywords.join(', ')}\n`);
        }
        if (botReport.modBots.length > 0) {
          process.stdout.write(
            `Moderation Bots: ${botReport.modBots
              .map((b) => `${b.username} (${b.botName})`)
              .join(', ')}\n`
          );
        }
        if (advisories.length > 0) {
          process.stdout.write(`\n${c.bold('Advisories:')}\n`);
          for (const adv of advisories) {
            process.stdout.write(`  - ${adv}\n`);
          }
        } else {
          process.stdout.write(`${c.green('No restrictive rules, slowmode, or anti-spam bots detected.')}\n`);
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
