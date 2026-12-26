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

function normalizeReplacementMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || '').trim();
    if (!key) continue;
    out[key] = typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
  }
  return out;
}

export function normalizeRebrandRulesInput(raw: unknown): RebrandRules {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const thumbModeNum = Number(obj.thumbnail_mode);
  const thumbPath =
    typeof obj.thumbnail_path === 'string' && obj.thumbnail_path.trim()
      ? obj.thumbnail_path.trim()
      : 'Resources/Thumbnails/cover.jpg';

  return {
    enabled: Boolean(obj.enabled),
    thumbnail_mode: [0, 1, 2].includes(thumbModeNum) ? (thumbModeNum as 0 | 1 | 2) : 1,
    thumbnail_path: thumbPath,
    strip_all_unlisted_links: Boolean(obj.strip_all_unlisted_links),
    username_replacements: normalizeReplacementMap(obj.username_replacements),
    link_replacements: normalizeReplacementMap(obj.link_replacements),
    clean_orphan_labels: obj.clean_orphan_labels !== false,
    custom_footer: typeof obj.custom_footer === 'string' ? obj.custom_footer : '',
  };
}

export function loadRebrandRules(): RebrandRules {
  ensureWorkspaceDirs();
  if (!fs.existsSync(REBRAND_RULES_FILE)) {
    fs.writeFileSync(REBRAND_RULES_FILE, JSON.stringify(DEFAULT_REBRAND_RULES, null, 2), 'utf8');
    return { ...DEFAULT_REBRAND_RULES };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(REBRAND_RULES_FILE, 'utf8'));
    return normalizeRebrandRulesInput(parsed);
  } catch {
    return { ...DEFAULT_REBRAND_RULES };
  }
}

export function saveRebrandRules(rules: unknown): RebrandRules {
  ensureWorkspaceDirs();
  const normalized = normalizeRebrandRulesInput(rules);
  fs.writeFileSync(REBRAND_RULES_FILE, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

export function resolveThumbnailPath(rules?: RebrandRules): string | null {
  const active = rules ? normalizeRebrandRulesInput(rules) : loadRebrandRules();
  const raw = active.thumbnail_path || 'Resources/Thumbnails/cover.jpg';
  try {
    const full = path.isAbsolute(raw) ? path.resolve(raw) : resolveSafePath(BASE_DIR, raw);
    if (!full.startsWith(BASE_DIR + path.sep)) return null;
    return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

/**
 * Slices a string to at most `maxCodeUnits` UTF-16 code units without splitting
 * a surrogate pair (e.g. emoji) at the cut boundary.
 */
export function sliceUtf16Safe(text: string | null | undefined, maxCodeUnits: number): string {
  const str = String(text || '');
  const limit = Math.max(0, Math.floor(maxCodeUnits));
  if (limit === 0) return '';
  if (str.length <= limit) return str;
  let end = limit;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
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
  const r = rules ? normalizeRebrandRulesInput(rules) : loadRebrandRules();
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
  const r = rules ? normalizeRebrandRulesInput(rules) : loadRebrandRules();
  const base = rawText || '';
  if (!r.enabled && !forceApply) return base;

  let formatted = base;

  // Sort keys longest-first and enforce token boundaries so @shop never corrupts @shop_official,
  // and pass a function replacer so $&, $', $1 in replacement text are treated literally.
  const usernameEntries = Object.entries(r.username_replacements || {}).sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [oldU, newU] of usernameEntries) {
    if (!oldU) continue;
    const prefixBoundary = oldU.startsWith('@') ? '(?<![\\w.])' : /\w/.test(oldU[0]) ? '\\b' : '';
    const suffixBoundary = /\w/.test(oldU[oldU.length - 1]) ? '(?![A-Za-z0-9_])' : '';
    const pattern = new RegExp(`${prefixBoundary}${escapeRegExp(oldU)}${suffixBoundary}`, 'gi');
    const replacement = String(newU ?? '');
    formatted = formatted.replace(pattern, () => replacement);
  }

  const preRuleFormatted = formatted;

  const linkEntries = Object.entries(r.link_replacements || {}).sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [oldL, newL] of linkEntries) {
    if (!oldL) continue;
    const suffixBoundary = oldL.endsWith('/') ? '' : '(?![A-Za-z0-9_/?#&=-])';
    const pattern = new RegExp(`${escapeRegExp(oldL)}${suffixBoundary}`, 'gi');
    const replacement = String(newL ?? '');
    formatted = formatted.replace(pattern, () => replacement);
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

  const changedByRules =
    formatted !== base || formatted !== preRuleFormatted;
  if (changedByRules) {
    formatted = formatted.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n');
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

  // Enforce Telegram's character limit (1,024 for media captions, 4,096 for text posts)
  // without splitting UTF-16 surrogate pairs (emojis).
  const limit = Math.max(1, Math.min(100_000, Math.floor(maxLength)));
  if (formatted.length > limit) {
    if (footer && footer.length + 8 < limit) {
      const maxBody = Math.max(20, limit - footer.length - 5);
      formatted = `${sliceUtf16Safe(formatted, maxBody).trimEnd()}...\n\n${footer}`;
    } else {
      formatted = `${sliceUtf16Safe(formatted, Math.max(1, limit - 3)).trimEnd()}...`;
    }
  }

  return formatted;
}

/**
 * Splits a rebranded text-only post into Telegram-safe messages without
 * truncating content or splitting UTF-16 surrogate pairs.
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
    if (splitAt < Math.floor(limit * 0.5)) {
      splitAt = sliceUtf16Safe(remaining, limit).length || limit;
    }

    const chunk = remaining.slice(0, splitAt);
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(splitAt);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
