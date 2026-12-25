import * as p from '@clack/prompts';
import type { Command } from 'commander';
import type { TelegramClient } from 'telegram';
import {
  createBroadcastChannelSafe,
  promoteOtherAccountsToCoAdmin,
  runChannelMultiplierJob,
} from '../../../server/catalogEngine.ts';
import { jobManager } from '../../../server/jobManager.ts';
import {
  createTelegramClient,
  ensureConnected,
  inspectRightsFromEntity,
  markedChannelIdFromEntity,
} from '../../../server/telegramClient.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { resolveChannelTarget } from '../../core/resolver.ts';

interface ChannelCreateCmdOptions {
  title?: string;
  source?: string;
  count?: string;
  withList?: boolean;
}

export function registerChannelCreateCommand(channelCmd: Command): void {
  channelCmd
    .command('create')
    .description('Auto-create 1–20 backup channels (+ optional list channels) and promote all other accounts to Co-Admin')
    .option('--title <name>', 'Base title for new backup channel(s)')
    .option('-s, --source <channel>', 'Clone naming/avatar from an existing source channel (ID, @username, link, or title)')
    .option('--count <1-20>', 'Number of backup channels to create (1–20)', '1')
    .option('--with-list', 'Also create matching "<Title> list" image catalog channels')
    .action(async (cmdOpts: ChannelCreateCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      const rawCount = Number(cmdOpts.count ?? 1);
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 20) {
        throw new CliExitError('`--count` must be an integer between 1 and 20.', 2);
      }
      const count = rawCount;
      const withList = Boolean(cmdOpts.withList);

      await initializeCoreStorage();

      let sourceInput = cmdOpts.source?.trim() || '';
      let baseTitle = cmdOpts.title?.trim() || '';

      const accounts = db.listAccountsRaw().filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);
      if (accounts.length === 0 && !globalOpts.dryRun) {
        throw new MissingPrerequisiteError('telegram_account', {
          message: 'No active Telegram accounts available. Run `mirrorgram auth login` first.',
          actionLabel: 'create a backup channel',
        });
      }

      if (!sourceInput && !baseTitle) {
        if (!interactive) {
          throw new CliExitError(
            'Provide either `--title <name>` or `--source <channel>` in non-interactive mode.',
            2
          );
        }
        const inputTitle = await p.text({
          message: 'Enter the base title for the backup channel(s):',
          placeholder: 'My Archive',
          validate: (v) => (String(v || '').trim().length > 0 ? undefined : 'Channel title is required.'),
        });
        if (p.isCancel(inputTitle)) throw new CliCancelledError();
        baseTitle = String(inputTitle).trim();
      }

      const plannedNames: string[] = [];
      let resolvedSourceTarget = sourceInput;
      if (sourceInput) {
        const res = resolveChannelTarget(sourceInput, { role: 'source' });
        if (res.matched) {
          resolvedSourceTarget = res.channel.channel_id;
          baseTitle = res.channel.title.replace(/\s+source$/i, '').trim() || res.channel.title;
        } else if (res.ambiguous) {
          throw new CliExitError(`Source channel "${sourceInput}" matched multiple saved channels. Use an exact ID or @username.`, 2);
        } else {
          resolvedSourceTarget = res.externalLocator || sourceInput;
          baseTitle = baseTitle || sourceInput;
        }
      }

      for (let i = 1; i <= count; i++) {
        const destTitle = sourceInput
          ? count === 1
            ? `${baseTitle} Destination`
            : `${baseTitle} Backup ${i}`
          : count === 1
            ? baseTitle
            : `${baseTitle} Backup ${i}`;
        plannedNames.push(destTitle);
        if (withList) {
          plannedNames.push(`${destTitle} list`);
        }
      }

      if (globalOpts.dryRun) {
        const preview = {
          dry_run: true,
          action: 'channel_create',
          mode: sourceInput ? 'multiplier' : 'standalone',
          source: sourceInput ? resolvedSourceTarget : null,
          count,
          with_list: withList,
          planned_channels: plannedNames,
          co_admin_candidates: Math.max(0, accounts.length - 1),
        };
        if (globalOpts.json) {
          emitJson(preview);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would create ${c.bold(String(plannedNames.length))} channel(s) and promote ${Math.max(0, accounts.length - 1)} other account(s) to Co-Admin:`
          );
          for (const name of plannedNames) {
            process.stdout.write(`  - ${name}\n`);
          }
        }
        return;
      }

      const abortController = new AbortController();
      const onSigInt = () => {
        writeLog(globalOpts, 'warn', 'Stopping safely after current channel...');
        abortController.abort();
      };
      process.on('SIGINT', onSigInt);

      let lastLogCount = jobManager.getState().logs.length;
      const unsub = jobManager.subscribe((state) => {
        if (state.logs.length > lastLogCount) {
          for (const entry of state.logs.slice(lastLogCount)) {
            writeLog(globalOpts, entry.level, entry.message);
          }
          lastLogCount = state.logs.length;
        }
      });

      try {
        if (sourceInput) {
          const summary = await runChannelMultiplierJob({
            sourceTarget: resolvedSourceTarget,
            count,
            includeList: withList,
            signal: abortController.signal,
          });
          if (globalOpts.json) {
            emitJson({
              ok: true,
              mode: 'multiplier',
              source: resolvedSourceTarget,
              count,
              with_list: withList,
              summary,
            });
          } else {
            writeLog(globalOpts, 'success', summary);
          }
          return;
        }

        // Standalone creation with explicit --title (reusing core createBroadcastChannelSafe & promoteOtherAccountsToCoAdmin)
        const creator = accounts[0];
        const pool = new Map<string, TelegramClient>();
        const created: Array<{ channel_id: string; title: string; is_list: boolean }> = [];

        try {
          const creatorClient = createTelegramClient(creator);
          pool.set(creator.phone, creatorClient);
          await ensureConnected(creatorClient);

          for (let i = 1; i <= count; i++) {
            if (abortController.signal.aborted) break;
            const destTitle = count === 1 ? baseTitle : `${baseTitle} Backup ${i}`;
            writeLog(globalOpts, 'info', `Creating channel "${destTitle}" (${i}/${count})...`);

            const destEntity = await createBroadcastChannelSafe(
              creatorClient,
              destTitle,
              `MirrorGram Backup Channel (${destTitle})`,
              abortController.signal
            );
            const destMarkedId = markedChannelIdFromEntity(destEntity);
            if (destMarkedId === null) {
              throw new Error(`Could not derive channel ID for "${destTitle}".`);
            }
            const destRights = inspectRightsFromEntity(destEntity);
            const actualDestTitle = destEntity.title || destTitle;

            db.addChannel(destMarkedId, actualDestTitle, 'destination', destEntity.username || null);
            db.saveChannelAccess({
              account_phone: creator.phone,
              channel_id: destMarkedId,
              channel_type: 'destination',
              access_hash: (destEntity.accessHash || 0).toString(),
              title: actualDestTitle,
              can_read: destRights.can_read,
              can_post: destRights.can_post,
              is_admin: destRights.is_admin,
              is_owner: destRights.is_owner,
              access_state: 'verified',
              permission_detail: destRights as unknown as Record<string, unknown>,
            });
            created.push({ channel_id: String(destMarkedId), title: actualDestTitle, is_list: false });

            await promoteOtherAccountsToCoAdmin(
              creatorClient,
              creator.phone,
              destEntity,
              destMarkedId,
              actualDestTitle,
              pool,
              abortController.signal
            );

            if (withList && !abortController.signal.aborted) {
              const listTitle = `${actualDestTitle} list`;
              await jobManager.sleepWithAbort(2000, abortController.signal);
              writeLog(globalOpts, 'info', `Creating list channel "${listTitle}"...`);

              const listEntity = await createBroadcastChannelSafe(
                creatorClient,
                listTitle,
                `Official Image Index & Directory for ${actualDestTitle}`,
                abortController.signal
              );
              const listMarkedId = markedChannelIdFromEntity(listEntity);
              if (listMarkedId !== null) {
                const listRights = inspectRightsFromEntity(listEntity);
                const actualListTitle = listEntity.title || listTitle;
                db.addChannel(listMarkedId, actualListTitle, 'destination', listEntity.username || null);
                db.saveChannelAccess({
                  account_phone: creator.phone,
                  channel_id: listMarkedId,
                  channel_type: 'destination',
                  access_hash: (listEntity.accessHash || 0).toString(),
                  title: actualListTitle,
                  can_read: listRights.can_read,
                  can_post: listRights.can_post,
                  is_admin: listRights.is_admin,
                  is_owner: listRights.is_owner,
                  access_state: 'verified',
                  permission_detail: listRights as unknown as Record<string, unknown>,
                });
                db.linkChannels(destMarkedId, listMarkedId, 'image_list');
                created.push({ channel_id: String(listMarkedId), title: actualListTitle, is_list: true });

                await promoteOtherAccountsToCoAdmin(
                  creatorClient,
                  creator.phone,
                  listEntity,
                  listMarkedId,
                  actualListTitle,
                  pool,
                  abortController.signal
                );
              }
            }

            if (i < count && !abortController.signal.aborted) {
              await jobManager.sleepWithAbort(3500, abortController.signal);
            }
          }
        } finally {
          for (const client of pool.values()) {
            await client.disconnect().catch(() => {});
          }
        }

        if (globalOpts.json) {
          emitJson({
            ok: true,
            mode: 'standalone',
            created_count: created.length,
            channels: created,
          });
        } else {
          writeLog(
            globalOpts,
            'success',
            `Created ${c.bold(String(created.length))} channel(s) and promoted other connected accounts to Co-Admin.`
          );
        }
      } finally {
        unsub();
        process.off('SIGINT', onSigInt);
      }
    });
}
