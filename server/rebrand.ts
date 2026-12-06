import fs from 'fs';
import path from 'path';
import type { RebrandRules } from '../src/types.ts';
import { BASE_DIR, REBRAND_RULES_FILE, ensureWorkspaceDirs, resolveSafePath } from './paths.ts';

export const DEFAULT_REBRAND_RULES: RebrandRules = {
  enabled: false,
  thumbnail_mode: 1,
  thumbnail_path: 'Resources/Thumbnails/cover.jpg',
  strip_all_unlisted_links: false,
  username_replacements: {
    '@old_handle_1': '@new_brand',
    '@old_handle_2': '@new_brand',
    '@spam_channel': '',
  },
  link_replacements: {
    'https://t.me/old_invite': 'https://t.me/new_invite',
    'https://advertiser.com': '',
  },
  clean_orphan_labels: true,
  custom_footer: '\n\nOfficial Backup: @new_brand',
};

export function loadRebrandRules(): RebrandRules {
  ensureWorkspaceDirs();
  if (!fs.existsSync(REBRAND_RULES_FILE)) {
    fs.writeFileSync(REBRAND_RULES_FILE, JSON.stringify(DEFAULT_REBRAND_RULES, null, 2), 'utf8');
    return { ...DEFAULT_REBRAND_RULES };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(REBRAND_RULES_FILE, 'utf8'));
    return {
      enabled: Boolean(parsed.enabled),
      thumbnail_mode: [0, 1, 2].includes(Number(parsed.thumbnail_mode))
        ? (Number(parsed.thumbnail_mode) as 0 | 1 | 2)
        : 1,
      thumbnail_path: typeof parsed.thumbnail_path === 'string' && parsed.thumbnail_path.trim()
        ? parsed.thumbnail_path.trim()
        : 'Resources/Thumbnails/cover.jpg',
      strip_all_unlisted_links: Boolean(parsed.strip_all_unlisted_links),
      username_replacements:
        parsed.username_replacements && typeof parsed.username_replacements === 'object'
          ? parsed.username_replacements
          : {},
      link_replacements:
        parsed.link_replacements && typeof parsed.link_replacements === 'object'
          ? parsed.link_replacements
          : {},
      clean_orphan_labels: parsed.clean_orphan_labels !== false,
      custom_footer: typeof parsed.custom_footer === 'string' ? parsed.custom_footer : '',
    };
  } catch {
    return { ...DEFAULT_REBRAND_RULES };
  }
}

export function saveRebrandRules(rules: RebrandRules): RebrandRules {
  ensureWorkspaceDirs();
  const normalized: RebrandRules = {
    enabled: Boolean(rules.enabled),
    thumbnail_mode: [0, 1, 2].includes(Number(rules.thumbnail_mode))
      ? (Number(rules.thumbnail_mode) as 0 | 1 | 2)
      : 1,
    thumbnail_path: rules.thumbnail_path?.trim() || 'Resources/Thumbnails/cover.jpg',
    strip_all_unlisted_links: Boolean(rules.strip_all_unlisted_links),
    username_replacements: rules.username_replacements || {},
    link_replacements: rules.link_replacements || {},
    clean_orphan_labels: Boolean(rules.clean_orphan_labels),
    custom_footer: typeof rules.custom_footer === 'string' ? rules.custom_footer : '',
  };
  fs.writeFileSync(REBRAND_RULES_FILE, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

export function resolveThumbnailPath(rules?: RebrandRules): string | null {
  const active = rules || loadRebrandRules();
  const raw = active.thumbnail_path || 'Resources/Thumbnails/cover.jpg';
  try {
    const full = path.isAbsolute(raw) ? path.resolve(raw) : resolveSafePath(BASE_DIR, raw);
    if (!full.startsWith(BASE_DIR + path.sep)) return null;
    return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

const TME_LINK_RE = /(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/\S+/gi;
const MENTION_RE = /(?<![\w.])@\w+/g;

export function sanitizeCaption(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(TME_LINK_RE, '')
    .replace(MENTION_RE, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasRebrandChanges(
  rawText: string | null | undefined,
  rules?: RebrandRules,
  isMedia = true
): boolean {
  const r = rules || loadRebrandRules();
  if (!r.enabled) return false;
  const text = rawText || '';
  if (!text.trim()) return false;
  const maxLen = isMedia ? 1024 : 4096;
  const rewritten = applyRebrandCaption(text, r, false, maxLen);
  return rewritten !== text;
}

function normalizeUrlForAllowlist(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

export function applyRebrandCaption(
  rawText: string | null | undefined,
  rules?: RebrandRules,
  forceApply = false,
  maxLength = 4096
): string {
  const r = rules || loadRebrandRules();
  const base = rawText || '';
  if (!r.enabled && !forceApply) return base;

  let formatted = base;

  for (const [oldU, newU] of Object.entries(r.username_replacements || {})) {
    if (!oldU) continue;
    formatted = formatted.replace(new RegExp(escapeRegExp(oldU), 'gi'), newU || '');
  }

  for (const [oldL, newL] of Object.entries(r.link_replacements || {})) {
    if (!oldL) continue;
    formatted = formatted.replace(new RegExp(escapeRegExp(oldL), 'gi'), newL || '');
  }

  if (r.strip_all_unlisted_links) {
    const allowedTargets = new Set(
      Object.values(r.link_replacements || {})
        .filter(Boolean)
        .map(normalizeUrlForAllowlist)
    );
    const linkPattern = /(?:https?:\/\/[^\s<>'"]+|(?:www\.)?(?:t|telegram)\.me\/[^\s<>'"]+)/gi;
    formatted = formatted.replace(linkPattern, (match) =>
      allowedTargets.has(normalizeUrlForAllowlist(match)) ? match : ''
    );
  }

  if (r.clean_orphan_labels) {
    formatted = formatted
      .replace(
        /^[ \t]*(?:join|link|channel|telegram|sponsored|official)[ \t]*(?:our|by)?[ \t]*(?:group|channel)?[ \t]*:[ \t]*$/gim,
        ''
      )
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const footer = (r.custom_footer || '').trim();
  if (footer && !formatted.includes(footer)) {
    formatted = formatted ? `${formatted}\n\n${footer}` : footer;
  }

  // Enforce Telegram's character limit (1,024 for media captions, 4,096 for text posts).
  // Media callers must pass the caption limit explicitly; text callers use 4,096.
  const limit = Math.max(1, Math.min(100_000, Math.floor(maxLength)));
  if (formatted.length > limit) {
    if (footer && footer.length + 8 < limit) {
      const maxBody = Math.max(20, limit - footer.length - 5);
      formatted = `${formatted.slice(0, maxBody).trimEnd()}...\n\n${footer}`;
    } else {
      formatted = `${formatted.slice(0, Math.max(1, limit - 3)).trimEnd()}...`;
    }
  }

  return formatted;
}

/**
 * Splits a rebranded text-only post into Telegram-safe messages without
 * truncating content. Prefers paragraph/word boundaries near the limit.
 */
export function splitTelegramText(text: string | null | undefined, maxLength = 4096): string[] {
  const limit = Math.max(1, Math.min(100_000, Math.floor(maxLength)));
  let remaining = String(text || '');
  if (!remaining) return [];

  const chunks: string[] = [];
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit + 1);
    let splitAt = window.lastIndexOf('\n');
    if (splitAt < Math.floor(limit * 0.5)) splitAt = window.lastIndexOf(' ');
    if (splitAt < Math.floor(limit * 0.5)) splitAt = limit;

    const chunk = remaining.slice(0, splitAt);
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(splitAt);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
