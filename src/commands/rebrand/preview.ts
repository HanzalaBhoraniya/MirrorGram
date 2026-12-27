import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  applyRebrandCaption,
  loadRebrandRules,
  normalizeRebrandRulesInput,
  sliceUtf16Safe,
} from '../../../server/rebrand.ts';
import type { RebrandRules } from '../../types.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';

export const TELEGRAM_MEDIA_CAPTION_LIMIT = 1024;
export const TELEGRAM_TEXT_MESSAGE_LIMIT = 4096;

export interface RebrandPreviewResult {
  original: string;
  output: string;
  limit: number;
  original_visible_length: number;
  visible_length: number;
  raw_length: number;
  within_limit: boolean;
  truncated: boolean;
  has_html_entities: boolean;
  changed: boolean;
}

const VOID_HTML_TAGS = new Set(['br', 'hr', 'img']);
const HTML_TAG_TOKEN_RE = /(<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>)/g;
const HTML_ENTITY_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeUrlForAllowlist(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

function decodeHtmlEntityLength(text: string): number {
  return text.replace(HTML_ENTITY_RE, 'X').length;
}

/**
 * Computes Telegram-visible character count for an HTML-formatted caption
 * (tags do not count toward Telegram's 1,024-char media caption limit; HTML entities count as 1 char).
 */
export function countTelegramVisibleChars(html: string): number {
  const withoutTags = String(html || '').replace(HTML_TAG_TOKEN_RE, '');
  return decodeHtmlEntityLength(withoutTags);
}

function applyTextRewrites(text: string, rules: RebrandRules): string {
  let out = text;

  const usernameEntries = Object.entries(rules.username_replacements || {}).sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [oldU, newU] of usernameEntries) {
    if (!oldU) continue;
    const prefixBoundary = oldU.startsWith('@') ? '(?<![\\w.])' : /\w/.test(oldU[0]) ? '\\b' : '';
    const suffixBoundary = /\w/.test(oldU[oldU.length - 1]) ? '(?![A-Za-z0-9_])' : '';
    const pattern = new RegExp(`${prefixBoundary}${escapeRegExp(oldU)}${suffixBoundary}`, 'gi');
    const replacement = String(newU ?? '');
    out = out.replace(pattern, () => replacement);
  }

  const linkEntries = Object.entries(rules.link_replacements || {}).sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [oldL, newL] of linkEntries) {
    if (!oldL) continue;
    const suffixBoundary = oldL.endsWith('/') ? '' : '(?![A-Za-z0-9_/?#&=-])';
    const pattern = new RegExp(`${escapeRegExp(oldL)}${suffixBoundary}`, 'gi');
    const replacement = String(newL ?? '');
    out = out.replace(pattern, () => replacement);
  }

  if (rules.strip_all_unlisted_links) {
    const allowedTargets = new Set(
      Object.values(rules.link_replacements || {})
        .filter(Boolean)
        .map(normalizeUrlForAllowlist)
    );
    const linkPattern = /(?:https?:\/\/[^\s<>'"]+|(?:www\.)?(?:t|telegram)\.me\/[^\s<>'"]+)/gi;
    out = out.replace(linkPattern, (match) =>
      allowedTargets.has(normalizeUrlForAllowlist(match)) ? match : ''
    );
  }

  if (out !== text) {
    out = out.replace(/[ \t]{2,}/g, ' ');
  }

  return out;
}

function rewriteAnchorHref(href: string, rules: RebrandRules): { href: string; stripped: boolean } {
  let rewritten = href;
  const linkEntries = Object.entries(rules.link_replacements || {}).sort(
    (a, b) => b[0].length - a[0].length
  );
  for (const [oldL, newL] of linkEntries) {
    if (!oldL) continue;
    const suffixBoundary = oldL.endsWith('/') ? '' : '(?![A-Za-z0-9_/?#&=-])';
    const pattern = new RegExp(`${escapeRegExp(oldL)}${suffixBoundary}`, 'gi');
    rewritten = rewritten.replace(pattern, () => String(newL ?? ''));
  }

  rewritten = rewritten.trim();
  if (!rewritten) {
    return { href: '', stripped: true };
  }

  if (rules.strip_all_unlisted_links) {
    const allowedTargets = new Set(
      Object.values(rules.link_replacements || {})
        .filter(Boolean)
        .map(normalizeUrlForAllowlist)
    );
    if (!allowedTargets.has(normalizeUrlForAllowlist(rewritten))) {
      return { href: '', stripped: true };
    }
  }

  return { href: rewritten, stripped: false };
}

/**
 * Slices a plain-text segment (which may contain HTML entities like `&amp;`)
 * to at most `maxVisible` visible characters without splitting entities or UTF-16 surrogate pairs.
 */
function sliceHtmlTextSafe(segment: string, maxVisible: number): string {
  if (maxVisible <= 0) return '';
  let out = '';
  let visible = 0;
  let i = 0;

  while (i < segment.length && visible < maxVisible) {
    if (segment[i] === '&') {
      const entityMatch = segment.slice(i).match(/^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/);
      if (entityMatch) {
        out += entityMatch[0];
        i += entityMatch[0].length;
        visible += 1;
        continue;
      }
    }

    const code = segment.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < segment.length) {
      const nextCode = segment.charCodeAt(i + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        if (visible + 2 > maxVisible) break;
        out += segment.slice(i, i + 2);
        i += 2;
        visible += 2;
        continue;
      }
    }

    out += segment[i];
    i += 1;
    visible += 1;
  }

  return out;
}

/**
 * Truncates an HTML string to at most `maxVisibleChars` visible characters while
 * preserving valid HTML tags and auto-closing any open formatting tags.
 */
export function truncateHtmlEntitySafe(
  html: string,
  maxVisibleChars: number,
  ellipsis = '...'
): { text: string; truncated: boolean } {
  const totalVisible = countTelegramVisibleChars(html);
  if (totalVisible <= maxVisibleChars) {
    return { text: html, truncated: false };
  }

  const budget = Math.max(0, maxVisibleChars - ellipsis.length);
  const tokens = html.split(HTML_TAG_TOKEN_RE);
  const openTags: string[] = [];
  let result = '';
  let usedVisible = 0;

  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('<') && token.endsWith('>') && /^<\/?[a-zA-Z]/.test(token)) {
      const closeMatch = token.match(/^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/);
      if (closeMatch) {
        const tagName = closeMatch[1].toLowerCase();
        const idx = openTags.lastIndexOf(tagName);
        if (idx >= 0) {
          openTags.splice(idx, 1);
          result += token;
        }
        continue;
      }

      const openMatch = token.match(/^<([a-zA-Z][a-zA-Z0-9-]*)(?:\s+[^<>]*)?(\/?)>$/);
      if (openMatch) {
        const tagName = openMatch[1].toLowerCase();
        const selfClosing = Boolean(openMatch[2]) || VOID_HTML_TAGS.has(tagName);
        if (usedVisible >= budget) break;
        result += token;
        if (!selfClosing) {
          openTags.push(tagName);
        }
        continue;
      }
    }

    const tokenVisible = decodeHtmlEntityLength(token);
    if (usedVisible + tokenVisible <= budget) {
      result += token;
      usedVisible += tokenVisible;
    } else {
      const remaining = budget - usedVisible;
      if (remaining > 0) {
        result += sliceHtmlTextSafe(token, remaining).trimEnd();
      }
      usedVisible = budget;
      break;
    }
  }

  const closingTags = openTags
    .reverse()
    .map((tag) => `</${tag}>`)
    .join('');

  return {
    text: `${result.trimEnd()}${closingTags}${ellipsis}`,
    truncated: true,
  };
}

/**
 * Entity-safe HTML caption rewriter for `mirrorgram rebrand preview`.
 * Preserves HTML formatting tags (`<b>`, `<i>`, `<code>`, `<a href="...">`, etc.),
 * rewrites URLs inside `<a href="...">`, applies username/link swaps & footer,
 * and enforces Telegram's 1,024-char media caption limit without corrupting tags.
 */
export function previewRebrandHtml(
  sample: string,
  rules?: RebrandRules,
  maxLength = TELEGRAM_MEDIA_CAPTION_LIMIT
): RebrandPreviewResult {
  const r = rules ? normalizeRebrandRulesInput(rules) : loadRebrandRules();
  const original = String(sample || '');
  const limit = Math.max(1, Math.min(100_000, Math.floor(maxLength)));
  const hasHtml = HTML_TAG_TOKEN_RE.test(original);
  HTML_TAG_TOKEN_RE.lastIndex = 0;

  // Fast path: plain text without HTML tags delegates directly to core applyRebrandCaption
  if (!hasHtml) {
    const rewritten = applyRebrandCaption(original, r, true, limit);
    const originalVisible = original.length;
    // Detect truncation by comparing against an unlimited pass
    const unlimited = applyRebrandCaption(original, r, true, 100_000);
    const truncated = unlimited.length > limit;
    return {
      original,
      output: rewritten,
      limit,
      original_visible_length: originalVisible,
      visible_length: rewritten.length,
      raw_length: rewritten.length,
      within_limit: rewritten.length <= limit,
      truncated,
      has_html_entities: false,
      changed: rewritten !== original,
    };
  }

  // Tokenize HTML tags vs text nodes so formatting entities remain valid
  const tokens = original.split(HTML_TAG_TOKEN_RE);
  const outTokens: string[] = [];
  let skipClosingAnchorDepth = 0;

  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('<') && token.endsWith('>') && /^<\/?[a-zA-Z]/.test(token)) {
      const anchorOpen = token.match(/^<a(\s+[^<>]*href\s*=\s*)(["'])([^"']*)\2([^<>]*)>$/i);
      if (anchorOpen) {
        const { href, stripped } = rewriteAnchorHref(anchorOpen[3], r);
        if (stripped) {
          skipClosingAnchorDepth++;
        } else {
          outTokens.push(`<a${anchorOpen[1]}${anchorOpen[2]}${href}${anchorOpen[2]}${anchorOpen[4]}>`);
        }
        continue;
      }

      if (/^<\/a\s*>$/i.test(token) && skipClosingAnchorDepth > 0) {
        skipClosingAnchorDepth--;
        continue;
      }

      outTokens.push(token);
      continue;
    }

    outTokens.push(applyTextRewrites(token, r));
  }

  let formatted = outTokens.join('');

  if (formatted !== original) {
    // Collapse consecutive horizontal spaces introduced across stripped tokens/tags
    // without touching attributes inside HTML tags or newlines.
    formatted = formatted.replace(/((?:^|<\/?[a-zA-Z][^>]*>)[^<]*)/g, (seg) => {
      if (!seg) return seg;
      const tagEnd = seg.startsWith('<') ? seg.indexOf('>') : -1;
      if (tagEnd >= 0) {
        return seg.slice(0, tagEnd + 1) + seg.slice(tagEnd + 1).replace(/[ \t]{2,}/g, ' ');
      }
      return seg.replace(/[ \t]{2,}/g, ' ');
    });
    // Also collapse a trailing space right before a closing tag followed by a space (e.g. "</b>  ")
    formatted = formatted.replace(/([ \t])(<\/[a-zA-Z][^>]*>)[ \t]+/g, '$1$2');
    // And collapse a space right after an opening/closing tag when preceded by a space (e.g. "</b>  🔥")
    formatted = formatted.replace(/(<\/[a-zA-Z][^>]*>)[ \t]{2,}/g, '$1 ');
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
  const visibleBeforeFooter = formatted.replace(HTML_TAG_TOKEN_RE, '');
  if (footer && !visibleBeforeFooter.includes(footer) && !formatted.includes(footer)) {
    formatted = formatted ? `${formatted}\n\n${footer}` : footer;
  }

  let truncated = false;
  const visibleLen = countTelegramVisibleChars(formatted);
  if (visibleLen > limit) {
    const footerVisibleLen = countTelegramVisibleChars(footer);
    if (footer && footerVisibleLen + 8 < limit) {
      const bodyOnly = formatted.endsWith(`\n\n${footer}`)
        ? formatted.slice(0, formatted.length - footer.length - 2)
        : formatted;
      const maxBodyVisible = Math.max(20, limit - footerVisibleLen - 2);
      const cut = truncateHtmlEntitySafe(bodyOnly, maxBodyVisible, '...');
      formatted = `${cut.text}\n\n${footer}`;
      truncated = true;
    } else {
      const cut = truncateHtmlEntitySafe(formatted, limit, '...');
      formatted = cut.text;
      truncated = cut.truncated;
    }
  }

  // Final guard for degenerate cases
  const finalVisible = countTelegramVisibleChars(formatted);
  if (finalVisible > limit) {
    formatted = sliceUtf16Safe(formatted, limit);
    truncated = true;
  }

  const visibleFinalCount = countTelegramVisibleChars(formatted);

  return {
    original,
    output: formatted,
    limit,
    original_visible_length: countTelegramVisibleChars(original),
    visible_length: visibleFinalCount,
    raw_length: formatted.length,
    within_limit: visibleFinalCount <= limit,
    truncated,
    has_html_entities: true,
    changed: formatted !== original,
  };
}

interface RebrandPreviewCmdOptions {
  text?: string;
  textOnly?: boolean;
}

export function registerRebrandPreviewCommand(rebrandCmd: Command): void {
  rebrandCmd
    .command('preview')
    .description('Test entity-safe HTML caption rewriting against Telegram character limits')
    .option('-t, --text <sample>', 'Sample caption text (supports Telegram HTML tags)')
    .option('--text-only', 'Evaluate against Telegram text-only limit (4,096 chars) instead of media caption limit (1,024 chars)')
    .action(async (cmdOpts: RebrandPreviewCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      let sample = cmdOpts.text;
      if (sample === undefined) {
        if (!interactive) {
          throw new CliExitError(
            'Provide sample text via `--text <sample>`. Example: `mirrorgram rebrand preview --text "<b>Join @old_handle_1</b>"`.',
            2
          );
        }
        const entered = await p.text({
          message: 'Enter sample caption to preview (HTML tags supported):',
          placeholder: '<b>Watch now</b> via @old_handle_1 https://t.me/old_invite',
          validate: (val) => (!val || !val.trim() ? 'Sample text is required.' : undefined),
        });
        if (p.isCancel(entered)) {
          throw new CliCancelledError('Preview cancelled.');
        }
        sample = String(entered);
      }

      const rules = loadRebrandRules();
      const limit = cmdOpts.textOnly ? TELEGRAM_TEXT_MESSAGE_LIMIT : TELEGRAM_MEDIA_CAPTION_LIMIT;
      const preview = previewRebrandHtml(sample, rules, limit);

      const payload = {
        ok: true,
        rules_enabled: rules.enabled,
        ...preview,
      };

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      const ratioColor = preview.truncated
        ? c.yellow
        : preview.visible_length > limit * 0.9
          ? c.yellow
          : c.green;

      writeLog(
        globalOpts,
        'info',
        `Rebrand Engine: ${rules.enabled ? c.green('ENABLED') : c.yellow('DISABLED (preview forced)')} | HTML entities: ${
          preview.has_html_entities ? c.cyan('preserved') : c.dim('none')
        }`
      );
      process.stdout.write(`\n${c.bold('Transformed Output:')}\n${preview.output}\n\n`);
      writeLog(
        globalOpts,
        preview.truncated ? 'warn' : 'success',
        `Caption length: ${ratioColor(`${preview.visible_length}/${preview.limit}`)} visible chars${
          preview.has_html_entities ? ` (${preview.raw_length} raw HTML chars)` : ''
        }${preview.truncated ? ' — truncated safely to fit Telegram limit' : ''}`
      );
    });
}
