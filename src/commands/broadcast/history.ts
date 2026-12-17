import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';

interface BroadcastHistoryCmdOptions {
  id?: string;
}

export function registerBroadcastHistoryCommand(broadcastCmd: Command): void {
  broadcastCmd
    .command('history')
    .description('List past broadcast campaigns or inspect per-recipient delivery logs (--id)')
    .option('--id <campaign_id>', 'Inspect detailed per-recipient delivery status for a specific campaign ID')
    .action(async (cmdOpts: BroadcastHistoryCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      await initializeCoreStorage();

      if (cmdOpts.id !== undefined && String(cmdOpts.id).trim() !== '') {
        const campaignId = Number(String(cmdOpts.id).trim().replace(/^#/, ''));
        if (!Number.isInteger(campaignId) || campaignId <= 0) {
          throw new CliExitError(`Invalid campaign ID: "${cmdOpts.id}".`, 2);
        }
        const campaign = db.getBroadcastCampaign(campaignId);
        if (!campaign) {
          throw new CliExitError(`Broadcast campaign #${campaignId} not found.`);
        }
        const recipients = db.listBroadcastRecipients(campaign.id);

        if (globalOpts.json) {
          emitJson({ campaign, recipients });
          return;
        }

        writeLog(
          globalOpts,
          'info',
          `${c.bold(`Campaign #${campaign.id}`)}${campaign.name ? ` (${campaign.name})` : ''} · Status: ${c.cyan(campaign.status)} · Targets: ${campaign.target_summary}`
        );
        writeLog(
          globalOpts,
          'info',
          `Sent: ${c.green(String(campaign.sent_count))}/${campaign.total_count} · Skipped: ${c.yellow(String(campaign.skipped_count))} · Failed: ${c.red(String(campaign.failed_count))}`
        );

        if (recipients.length === 0) {
          writeLog(globalOpts, 'info', 'No recipients recorded for this campaign.');
          return;
        }

        const table = renderTable(
          ['User ID', 'Recipient', 'Status', 'Error / Detail', 'Updated'],
          recipients.map((r) => {
            const statusText =
              r.status === 'sent'
                ? c.green(r.status)
                : r.status === 'skipped'
                  ? c.yellow(r.status)
                  : r.status === 'failed'
                    ? c.red(r.status)
                    : c.dim(r.status);
            return [
              c.dim(r.user_id),
              r.display_name || (r.username ? `@${r.username}` : r.user_id),
              statusText,
              r.error_reason ? r.error_reason : c.dim('—'),
              c.dim(r.updated_at.slice(0, 19).replace('T', ' ')),
            ];
          }),
          c
        );
        process.stdout.write(`${table}\n`);
        return;
      }

      const campaigns = db.listBroadcastCampaigns(50);
      if (globalOpts.json) {
        emitJson(campaigns);
        return;
      }

      if (campaigns.length === 0) {
        writeLog(
          globalOpts,
          'info',
          'No broadcast campaigns recorded yet. Run `mirrorgram broadcast run --help` to get started.'
        );
        return;
      }

      const table = renderTable(
        ['ID', 'Name / Target', 'Status', 'Sent', 'Skipped', 'Failed', 'Updated'],
        campaigns.map((camp) => {
          const statusColored =
            camp.status === 'completed'
              ? c.green(camp.status)
              : camp.status === 'paused_peer_flood'
                ? c.red(camp.status)
                : camp.status === 'paused'
                  ? c.yellow(camp.status)
                  : c.cyan(camp.status);
          return [
            `#${camp.id}`,
            camp.name ? `${c.bold(camp.name)} (${camp.target_summary})` : camp.target_summary,
            statusColored,
            `${camp.sent_count}/${camp.total_count}`,
            String(camp.skipped_count),
            String(camp.failed_count),
            c.dim(camp.updated_at.slice(0, 19).replace('T', ' ')),
          ];
        }),
        c
      );
      process.stdout.write(`${table}\n`);
    });
}
