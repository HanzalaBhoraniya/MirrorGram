import * as p from '@clack/prompts';
import type { Command } from 'commander';
import path from 'path';
import { runPdfCatalogJob } from '../../../server/catalogEngine.ts';
import { jobManager } from '../../../server/jobManager.ts';
import { PDF_DIR } from '../../../server/paths.ts';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { createItemProgress, printScorecard } from '../../core/progress.ts';
import {
  resolveChannelTarget,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';
import { ensureOutputDirOrThrow } from '../../core/safe_paths.ts';

export type PdfCatalogMode = 'photo-book' | 'catalog';

export function normalizePdfMode(raw: string | undefined): {
  mode: PdfCatalogMode;
  style: 'photobook' | 'catalog';
} {
  const val = String(raw || 'catalog').trim().toLowerCase();
  if (val === 'photo-book' || val === 'photobook' || val === 'photo') {
    return { mode: 'photo-book', style: 'photobook' };
  }
  if (val === 'catalog' || val === 'catalogue') {
    return { mode: 'catalog', style: 'catalog' };
  }
  throw new CliExitError(
    `Invalid --mode "${raw}". Expected "photo-book" or "catalog".`,
    2
  );
}

interface CatalogPdfCmdOptions {
  source?: string;
  mode?: string;
  photosOnly?: boolean;
  output?: string;
}

export function registerCatalogPdfCommand(catalogCmd: Command): void {
  catalogCmd
    .command('pdf')
    .description('Compile channel images into an A4 Pure Photo Book or Annotated Catalog PDF')
    .option('-s, --source <channel>', 'Channel to scan (ID, @username, t.me link, or fuzzy title)')
    .option('--mode <mode>', 'PDF layout mode: photo-book or catalog')
    .option('--photos-only', 'Include only native Telegram photos (skip image documents)')
    .option('-o, --output <output_dir>', 'Output directory for generated PDF (default: Resources/PDFs)')
    .action(async (cmdOpts: CatalogPdfCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      let targetLocator: string;
      let targetLabel: string;
      let resolvedChannelId: string | null = null;

      if (cmdOpts.source && cmdOpts.source.trim()) {
        const res = resolveChannelTarget(cmdOpts.source.trim());
        if (res.matched) {
          targetLocator = String(res.channel.channel_id);
          targetLabel = res.channel.title;
          resolvedChannelId = String(res.channel.channel_id);
        } else if (res.ambiguous) {
          const picked = await resolveOrPromptSavedChannel(cmdOpts.source.trim(), {
            message: 'Select the channel to build a PDF catalog from:',
            globalOpts,
          });
          targetLocator = String(picked.channel.channel_id);
          targetLabel = picked.channel.title;
          resolvedChannelId = String(picked.channel.channel_id);
        } else if (res.externalLocator) {
          targetLocator = res.externalLocator;
          targetLabel = res.externalLocator;
        } else {
          throw new CliExitError(
            `No saved channel matching "${cmdOpts.source}" was found. Pass a -100... ID, @username, t.me link, or run \`mirrorgram channel list\`.`
          );
        }
      } else {
        const picked = await resolveOrPromptSavedChannel(undefined, {
          message: 'Select a channel to compile into a PDF catalog:',
          globalOpts,
        });
        targetLocator = String(picked.channel.channel_id);
        targetLabel = picked.channel.title;
        resolvedChannelId = String(picked.channel.channel_id);
      }

      let rawMode = cmdOpts.mode;
      if (!rawMode && interactive) {
        const chosen = await p.select({
          message: 'Select PDF catalog layout mode:',
          options: [
            {
              value: 'catalog',
              label: 'Catalog (with captions & clickable Telegram links)',
              hint: 'Annotated A4 pages',
            },
            {
              value: 'photo-book',
              label: 'Pure Photo Book (full-page images)',
              hint: 'Minimal margins, image-first',
            },
          ],
        });
        if (p.isCancel(chosen)) {
          throw new CliCancelledError('PDF catalog generation cancelled.');
        }
        rawMode = String(chosen);
      }

      const { mode, style } = normalizePdfMode(rawMode);
      const outputDir = cmdOpts.output ? path.resolve(cmdOpts.output) : PDF_DIR;
      const photosOnly = Boolean(cmdOpts.photosOnly);
      ensureOutputDirOrThrow(outputDir, { dryRun: globalOpts.dryRun });

      if (globalOpts.dryRun) {
        const payload = {
          ok: true,
          dry_run: true,
          action: 'catalog_pdf',
          channel_id: resolvedChannelId,
          channel: targetLabel,
          locator: targetLocator,
          mode,
          photos_only: photosOnly,
          output_dir: outputDir,
        };
        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would compile ${c.cyan(mode)} PDF from ${c.bold(targetLabel)} (${
              photosOnly ? 'native photos only' : 'all images'
            }) → ${c.dim(outputDir)}`
          );
        }
        return;
      }

      const abortController = new AbortController();
      const onSigInt = () => {
        writeLog(globalOpts, 'warn', 'Stopping PDF generation safely and discarding partial output...');
        abortController.abort();
      };
      process.on('SIGINT', onSigInt);

      const pdfStartedAt = Date.now();
      let lastLogCount = jobManager.getState().logs.length;
      let pdfBar: ReturnType<typeof createItemProgress> | null = null;
      const unsub = jobManager.subscribe((state) => {
        if (!globalOpts.json && state.status === 'running' && state.overall_total && state.overall_total > 0) {
          if (!pdfBar) {
            pdfBar = createItemProgress('PDF catalog', state.overall_total, {
              json: globalOpts.json,
              color: globalOpts.color,
              noAnim: globalOpts.noAnim,
              tabTitle: 'MirrorGram catalog',
            });
          }
          pdfBar.set(state.overall_done, state.phase);
        }
        if (state.logs.length > lastLogCount) {
          for (const entry of state.logs.slice(lastLogCount)) {
            writeLog(globalOpts, entry.level, entry.message);
          }
          lastLogCount = state.logs.length;
        }
      });

      try {
        writeLog(
          globalOpts,
          'info',
          `Compiling ${c.cyan(mode)} PDF for ${c.bold(targetLabel)} → ${c.dim(outputDir)}...`
        );

        const summary = await runPdfCatalogJob({
          target: targetLocator,
          style,
          strictPhotosOnly: photosOnly,
          outputDir,
          signal: abortController.signal,
        });

        const matchFile = summary.match(/^PDF ready:\s+([^\s]+\.pdf)/);
        const pdfFilename = matchFile ? matchFile[1] : null;
        const pdfPath = pdfFilename ? path.join(outputDir, pdfFilename) : null;

        const payload = {
          ok: !abortController.signal.aborted,
          aborted: abortController.signal.aborted,
          channel_id: resolvedChannelId,
          channel: targetLabel,
          mode,
          photos_only: photosOnly,
          output_dir: outputDir,
          pdf_filename: pdfFilename,
          pdf_path: pdfPath,
          summary,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          printScorecard({
            title: 'PDF catalog',
            saved: pdfPath ? 1 : 0,
            skipped: 0,
            failed: abortController.signal.aborted ? 1 : 0,
            elapsedMs: Date.now() - pdfStartedAt,
            outputPath: pdfPath || outputDir,
            json: globalOpts.json,
            color: globalOpts.color,
          });
        }
      } finally {
        (pdfBar as ReturnType<typeof createItemProgress> | null)?.clear();
        unsub();
        process.off('SIGINT', onSigInt);
      }
    });
}
