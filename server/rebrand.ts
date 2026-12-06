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

export function hasRebrandChanges(rawText: string | null | undefined, rules?: RebrandRules): boolean {
  const r = rules || loadRebrandRules();
  if (!r.enabled) return false;
  const text = rawText || '';
  if ((r.custom_footer || '').trim()) return true;
  if (r.strip_all_unlisted_links && /https?:\/\/\S+/i.test(text)) return true;
  for (const oldU of Object.keys(r.username_replacements || {})) {
    if (oldU && new RegExp(escapeRegExp(oldU), 'i').test(text)) return true;
  }
  for (const oldL of Object.keys(r.link_replacements || {})) {
    if (oldL && new RegExp(escapeRegExp(oldL), 'i').test(text)) return true;
  }
  return false;
}

export function applyRebrandCaption(
  rawText: string | null | undefined,
  rules?: RebrandRules,
  forceApply = false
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
        .map((s) => s.toLowerCase())
    );
    formatted = formatted.replace(/https?:\/\/[^\s<>'"]+/gi, (match) =>
      allowedTargets.has(match.toLowerCase()) ? match : ''
    );
  }

  if (r.clean_orphan_labels) {
    formatted = formatted
      .replace(
        /^[ \t]*(?:join|link|channel|telegram|sponsored|official)[ \t]*(?:our|by)?[ \t]*(?:group|channel)?[ \t]*:[ \t]*$/gim,
        ''
      )
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const footer = (r.custom_footer || '').trim();
  if (footer && !formatted.includes(footer)) {
    formatted = formatted ? `${formatted}\n\n${footer}` : footer;
  }

  // Enforce Telegram's 1,024-character media caption limit
  if (formatted.length > 1024) {
    if (footer) {
      const maxBody = Math.max(50, 1024 - footer.length - 5);
      formatted = `${formatted.slice(0, maxBody).trimEnd()}...\n\n${footer}`;
    } else {
      formatted = `${formatted.slice(0, 1021).trimEnd()}...`;
    }
  }

  return formatted;
}
