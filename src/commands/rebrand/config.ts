import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import {
  isJpegBuffer,
  isWithinThumbnailLimit,
  MAX_THUMBNAIL_BYTES,
} from '../../../server/imageValidation.ts';
import {
  DEFAULT_THUMBNAIL_PATH,
  REBRAND_RULES_FILE,
  ensureWorkspaceDirs,
} from '../../../server/paths.ts';
import {
  loadRebrandRules,
  resolveThumbnailPath,
  saveRebrandRules,
} from '../../../server/rebrand.ts';
import type { RebrandRules } from '../../types.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';

export const COVER_MODE_LABELS: Record<0 | 1 | 2, string> = {
  0: 'Off (keep original video thumbnails)',
  1: 'Hybrid (relayed videos only)',
  2: 'Full Video Rebrand (all videos)',
};

export function parseCoverMode(raw: string): 0 | 1 | 2 {
  const trimmed = String(raw || '').trim();
  if (trimmed === '0' || trimmed === '1' || trimmed === '2') {
    return Number(trimmed) as 0 | 1 | 2;
  }
  throw new CliExitError(
    `Invalid --cover-mode "${raw}". Expected 0 (Off), 1 (Hybrid), or 2 (Full Video Rebrand).`,
    2
  );
}

export function parseOnOff(raw: string, flagName: string): boolean {
  const v = String(raw || '').trim().toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(v)) return true;
  if (['off', 'false', '0', 'no'].includes(v)) return false;
  throw new CliExitError(`Invalid ${flagName} "${raw}". Expected "on" or "off".`, 2);
}

export function isLinkKey(key: string): boolean {
  const k = key.trim();
  if (!k || k.startsWith('@')) return false;
  return /^(?:https?:\/\/|(?:www\.)?(?:t|telegram)\.me\/)/i.test(k) || k.includes('://') || k.includes('/');
}

export function parseSwapPair(raw: string): { oldKey: string; newVal: string; bucket: 'username' | 'link' } {
  const idx = raw.indexOf('=');
  if (idx <= 0) {
    throw new CliExitError(
      `Invalid --swap "${raw}". Expected <old=new> (for example --swap @old=@new or --swap https://t.me/old=https://t.me/new).`,
      2
    );
  }
  const oldKey = raw.slice(0, idx).trim();
  const newVal = raw.slice(idx + 1).trim();
  if (!oldKey) {
    throw new CliExitError(`Invalid --swap "${raw}". Replacement key cannot be empty.`, 2);
  }
  return {
    oldKey,
    newVal,
    bucket: isLinkKey(oldKey) ? 'link' : 'username',
  };
}

function removeSwapKey(rules: RebrandRules, targetKey: string): boolean {
  const needle = targetKey.trim();
  const needleLower = needle.toLowerCase();
  let removed = false;

  for (const map of [rules.username_replacements, rules.link_replacements]) {
    for (const k of Object.keys(map)) {
      if (k === needle || k.toLowerCase() === needleLower) {
        delete map[k];
        removed = true;
      }
    }
  }
  return removed;
}

function validateCoverFile(coverPath: string): { resolved: string; buffer: Buffer } {
  const resolved = path.resolve(coverPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new CliExitError(`Cover image not found: ${resolved}`, 2);
  }
  const buffer = fs.readFileSync(resolved);
  if (!isJpegBuffer(buffer)) {
    throw new CliExitError('Custom video cover must be a valid JPEG (.jpg) image.', 2);
  }
  if (!isWithinThumbnailLimit(buffer.length)) {
    throw new CliExitError(
      `Cover image exceeds ${Math.floor(MAX_THUMBNAIL_BYTES / 1024)} KB Telegram thumbnail limit.`,
      2
    );
  }
  return { resolved, buffer };
}

function collectOption(value: string, prev: string[]): string[] {
  prev.push(value);
  return prev;
}

interface RebrandConfigCmdOptions {
  swap?: string[];
  removeSwap?: string[];
  footer?: string;
  stripUnlisted?: string;
  coverMode?: string;
  cover?: string;
}

function printRulesSummary(rules: RebrandRules, c: ReturnType<typeof createColorizer>): void {
  const coverExists = Boolean(resolveThumbnailPath(rules));
  const summaryRows: string[][] = [
    ['Engine Status', rules.enabled ? c.green('ENABLED') : c.yellow('DISABLED')],
    ['Video Cover Mode', `${rules.thumbnail_mode} — ${COVER_MODE_LABELS[rules.thumbnail_mode]}`],
    [
      'Cover Image',
      `${rules.thumbnail_path} ${coverExists ? c.green('(ready)') : c.dim('(not uploaded)')}`,
    ],
    ['Strip Unlisted Links', rules.strip_all_unlisted_links ? c.yellow('ON') : c.dim('OFF')],
    ['Clean Orphan Labels', rules.clean_orphan_labels ? c.green('ON') : c.dim('OFF')],
    ['Custom Footer', rules.custom_footer ? JSON.stringify(rules.custom_footer) : c.dim('(none)')],
    ['Config File', c.dim(REBRAND_RULES_FILE)],
  ];

  process.stdout.write(`${renderTable(['Setting', 'Value'], summaryRows, c)}\n`);

  const swapRows: string[][] = [
    ...Object.entries(rules.username_replacements).map(([k, v]) => [
      c.cyan('username'),
      k,
      v || c.dim('(strip)'),
    ]),
    ...Object.entries(rules.link_replacements).map(([k, v]) => [
      c.magenta('link'),
      k,
      v || c.dim('(strip)'),
    ]),
  ];

  if (swapRows.length > 0) {
    process.stdout.write(`\n${renderTable(['Type', 'Find', 'Replace With'], swapRows, c)}\n`);
  }
}

export function registerRebrandConfigCommand(rebrandCmd: Command): void {
  rebrandCmd
    .command('config')
    .description('View or update rebrand_rules.json swaps, footer, unlisted-link stripping, and video cover')
    .option('--swap <old=new>', 'Add or update a username/link replacement rule (repeatable)', collectOption, [])
    .option('--remove-swap <old>', 'Remove a username/link replacement rule (repeatable)', collectOption, [])
    .option('--footer <text>', 'Set custom caption footer (pass "" to clear)')
    .option('--strip-unlisted <on|off>', 'Strip any link not listed in replacement targets (on/off)')
    .option('--cover-mode <mode>', 'Video cover mode: 0 (Off), 1 (Hybrid), 2 (Full Video Rebrand)')
    .option('--cover <path>', 'Path to a JPEG video cover image (<= 512 KB) to install')
    .action(async (cmdOpts: RebrandConfigCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      const current = loadRebrandRules();
      const next: RebrandRules = {
        ...current,
        username_replacements: { ...current.username_replacements },
        link_replacements: { ...current.link_replacements },
      };

      const hasMutationFlags =
        (cmdOpts.swap && cmdOpts.swap.length > 0) ||
        (cmdOpts.removeSwap && cmdOpts.removeSwap.length > 0) ||
        cmdOpts.footer !== undefined ||
        cmdOpts.stripUnlisted !== undefined ||
        cmdOpts.coverMode !== undefined ||
        cmdOpts.cover !== undefined;

      const changes: string[] = [];
      let coverBufferToInstall: Buffer | null = null;

      if (hasMutationFlags) {
        for (const rawSwap of cmdOpts.swap || []) {
          const parsed = parseSwapPair(rawSwap);
          if (parsed.bucket === 'link') {
            next.link_replacements[parsed.oldKey] = parsed.newVal;
          } else {
            next.username_replacements[parsed.oldKey] = parsed.newVal;
          }
          changes.push(`swap ${parsed.oldKey} → ${parsed.newVal || '(strip)'}`);
        }

        for (const rawRemove of cmdOpts.removeSwap || []) {
          const removed = removeSwapKey(next, rawRemove);
          changes.push(removed ? `removed ${rawRemove}` : `not found: ${rawRemove}`);
        }

        if (cmdOpts.footer !== undefined) {
          next.custom_footer = cmdOpts.footer;
          changes.push(`footer set`);
        }

        if (cmdOpts.stripUnlisted !== undefined) {
          next.strip_all_unlisted_links = parseOnOff(cmdOpts.stripUnlisted, '--strip-unlisted');
          changes.push(`strip_all_unlisted_links=${next.strip_all_unlisted_links}`);
        }

        if (cmdOpts.coverMode !== undefined) {
          next.thumbnail_mode = parseCoverMode(cmdOpts.coverMode);
          changes.push(`cover_mode=${next.thumbnail_mode}`);
        }

        if (cmdOpts.cover !== undefined) {
          const validated = validateCoverFile(cmdOpts.cover);
          coverBufferToInstall = validated.buffer;
          next.thumbnail_path = 'Resources/Thumbnails/cover.jpg';
          changes.push(`cover=${validated.resolved}`);
        }
      } else if (interactive) {
        // Interactive @clack/prompts editor when run with no flags
        while (true) {
          const action = await p.select({
            message: 'Rebrand configuration editor:',
            options: [
              { value: 'add_swap', label: 'Add / update swap rule', hint: '@username or URL replacement' },
              { value: 'remove_swap', label: 'Remove swap rule', hint: 'Delete an existing rule' },
              { value: 'footer', label: 'Edit custom footer', hint: next.custom_footer ? 'currently set' : 'empty' },
              {
                value: 'strip_unlisted',
                label: `Strip unlisted links (${next.strip_all_unlisted_links ? 'ON' : 'OFF'})`,
                hint: 'Toggle stripping of unknown URLs',
              },
              {
                value: 'cover_mode',
                label: `Video cover mode (${next.thumbnail_mode})`,
                hint: COVER_MODE_LABELS[next.thumbnail_mode],
              },
              { value: 'cover_path', label: 'Install custom JPEG video cover', hint: next.thumbnail_path },
              { value: 'save', label: 'Save & exit', hint: changes.length > 0 ? `${changes.length} pending change(s)` : 'no changes' },
            ],
          });

          if (p.isCancel(action)) {
            throw new CliCancelledError('Rebrand configuration cancelled.');
          }
          if (action === 'save') break;

          if (action === 'add_swap') {
            const pair = await p.text({
              message: 'Enter replacement as <old=new> (leave right side blank to strip):',
              placeholder: '@old_channel=@my_brand',
              validate: (val) => (!val || !val.includes('=') ? 'Format must be <old=new>.' : undefined),
            });
            if (p.isCancel(pair)) continue;
            const parsed = parseSwapPair(String(pair));
            if (parsed.bucket === 'link') {
              next.link_replacements[parsed.oldKey] = parsed.newVal;
            } else {
              next.username_replacements[parsed.oldKey] = parsed.newVal;
            }
            changes.push(`swap ${parsed.oldKey} → ${parsed.newVal || '(strip)'}`);
          } else if (action === 'remove_swap') {
            const keys = [
              ...Object.keys(next.username_replacements),
              ...Object.keys(next.link_replacements),
            ];
            if (keys.length === 0) {
              p.log.warn('No swap rules are currently configured.');
              continue;
            }
            const pick = await p.select({
              message: 'Select a rule to remove:',
              options: keys.map((k) => ({ value: k, label: k })),
            });
            if (p.isCancel(pick)) continue;
            removeSwapKey(next, String(pick));
            changes.push(`removed ${String(pick)}`);
          } else if (action === 'footer') {
            const footerVal = await p.text({
              message: 'Custom footer text (leave blank to clear):',
              initialValue: next.custom_footer,
            });
            if (p.isCancel(footerVal)) continue;
            next.custom_footer = String(footerVal);
            changes.push('footer updated');
          } else if (action === 'strip_unlisted') {
            next.strip_all_unlisted_links = !next.strip_all_unlisted_links;
            changes.push(`strip_all_unlisted_links=${next.strip_all_unlisted_links}`);
          } else if (action === 'cover_mode') {
            const pickedMode = await p.select({
              message: 'Select video cover mode:',
              options: [
                { value: '0', label: '0 — Off', hint: COVER_MODE_LABELS[0] },
                { value: '1', label: '1 — Hybrid', hint: COVER_MODE_LABELS[1] },
                { value: '2', label: '2 — Full Video Rebrand', hint: COVER_MODE_LABELS[2] },
              ],
            });
            if (p.isCancel(pickedMode)) continue;
            next.thumbnail_mode = parseCoverMode(String(pickedMode));
            changes.push(`cover_mode=${next.thumbnail_mode}`);
          } else if (action === 'cover_path') {
            const coverInput = await p.text({
              message: 'Path to JPEG cover image (<= 512 KB):',
              placeholder: './cover.jpg',
            });
            if (p.isCancel(coverInput) || !String(coverInput).trim()) continue;
            const validated = validateCoverFile(String(coverInput).trim());
            coverBufferToInstall = validated.buffer;
            next.thumbnail_path = 'Resources/Thumbnails/cover.jpg';
            changes.push(`cover=${validated.resolved}`);
          }
        }
      }

      const mutated = changes.length > 0;
      let saved = next;

      if (mutated && !globalOpts.dryRun) {
        if (coverBufferToInstall) {
          ensureWorkspaceDirs();
          fs.writeFileSync(DEFAULT_THUMBNAIL_PATH, coverBufferToInstall);
        }
        saved = saveRebrandRules(next);
      }

      const payload = {
        ok: true,
        dry_run: globalOpts.dryRun,
        updated: mutated && !globalOpts.dryRun,
        changes,
        config_path: REBRAND_RULES_FILE,
        cover_installed: Boolean(resolveThumbnailPath(saved)) || Boolean(coverBufferToInstall && globalOpts.dryRun),
        rules: saved,
      };

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      if (mutated) {
        writeLog(
          globalOpts,
          globalOpts.dryRun ? 'info' : 'success',
          `${globalOpts.dryRun ? '[dry-run] Would apply' : 'Saved'} ${changes.length} rebrand config change(s): ${changes.join(', ')}`
        );
      }
      printRulesSummary(saved, c);
    });
}
