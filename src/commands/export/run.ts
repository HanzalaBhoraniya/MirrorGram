import type { Command } from 'commander';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Api, type TelegramClient } from 'telegram';
import type { RawChannelRecord } from '../../../server/db.ts';
import { findWorkingAccountForChannel } from '../../../server/telegramClient.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  attachFilterOptions,
  compileMessageFilter,
  extractFilterableFromTelegramMessage,
  formatBytes,
  matchesMessageFilter,
  serializeFilterSummary,
  type FilterCliOptions,
  type MediaType,
} from '../../core/filters.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { printScorecard, withSpinner } from '../../core/progress.ts';
import {
  parseChannelInput,
  resolveChannelTarget,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';
import { ensureOutputDirOrThrow } from '../../core/safe_paths.ts';
import {
  createTelegramSwarmSources,
  DEFAULT_DOWNLOAD_THREADS,
  downloadFileSwarm,
} from '../../core/swarm_downloader.ts';
import { sanitizePathSegment } from '../../core/templates.ts';
import { parseMessageRange, type MessageRange } from '../backup/run.ts';
import { parseThreadsOption } from '../download/run.ts';

export type ExportFormat = 'json' | 'ndjson' | 'md' | 'html';
export const VALID_EXPORT_FORMATS: readonly ExportFormat[] = ['json', 'ndjson', 'md', 'html'];
export const DEFAULT_EXPORT_DIR_TEMPLATE = './Exports/%(channel)s';

export interface ExportedReaction {
  emoticon: string;
  count: number;
}

export interface ExportedSender {
  id: string | null;
  name: string | null;
  username: string | null;
}

export interface ExportedMedia {
  type: MediaType;
  filename: string | null;
  ext: string | null;
  mime_type: string | null;
  size_bytes: number;
  local_path: string | null;
}

export interface ExportedMessageRecord {
  id: number;
  date: string;
  date_unix: number;
  sender: ExportedSender;
  reply_to_msg_id: number | null;
  grouped_id: string | null;
  text: string;
  views: number | null;
  forwards: number | null;
  reactions: ExportedReaction[];
  media: ExportedMedia | null;
  sha256: string;
}

export interface ExportedMemberRecord {
  id: string;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  phone: string | null;
  bot: boolean;
  verified: boolean;
  scam: boolean;
  fake: boolean;
  status: string | null;
}

export interface ExportChannelMeta {
  id: string;
  title: string;
  username: string | null;
  exported_at: string;
}

export interface ExportCmdOptions extends FilterCliOptions {
  source?: string;
  url?: string;
  range?: string;
  format?: string;
  withMedia?: boolean;
  members?: boolean;
  output?: string;
  threads?: string;
  offline?: boolean;
}

export function parseExportFormat(raw: string | undefined): ExportFormat {
  if (!raw || !String(raw).trim()) return 'json';
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'markdown') return 'md';
  if (norm === 'jsonl') return 'ndjson';
  if ((VALID_EXPORT_FORMATS as readonly string[]).includes(norm)) {
    return norm as ExportFormat;
  }
  throw new CliExitError(
    `Invalid --format "${raw}". Valid formats: ${VALID_EXPORT_FORMATS.join(', ')}.`,
    2
  );
}

export function resolveExportOutputDir(
  template: string | undefined,
  channelTitle: string,
  channelId: string | number,
  cwd: string = process.cwd()
): string {
  const raw = String(template || '').trim() || DEFAULT_EXPORT_DIR_TEMPLATE;
  const safeChannel = sanitizePathSegment(channelTitle, `channel_${channelId}`);
  const safeChannelId = sanitizePathSegment(String(channelId), '0');
  const expanded = raw
    .replace(/%\(channel\)s/gi, safeChannel)
    .replace(/%\(channel_id\)s/gi, safeChannelId);
  return path.resolve(cwd, expanded);
}

export function computeMessageFingerprint(
  record: Omit<ExportedMessageRecord, 'sha256'>,
  mediaBuffer?: Buffer
): string {
  const hash = crypto.createHash('sha256');
  hash.update(
    JSON.stringify({
      id: record.id,
      date_unix: record.date_unix,
      sender_id: record.sender.id,
      reply_to_msg_id: record.reply_to_msg_id,
      grouped_id: record.grouped_id,
      text: record.text,
      media: record.media
        ? {
            type: record.media.type,
            filename: record.media.filename,
            size_bytes: record.media.size_bytes,
          }
        : null,
    })
  );
  if (mediaBuffer && mediaBuffer.length > 0) {
    hash.update(mediaBuffer);
  }
  return hash.digest('hex');
}

export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeMarkdownInline(value: string): string {
  return String(value ?? '').replace(/([\\`*_{}[\]()#+\-.!|])/g, '\\$1');
}

export function renderExportMarkdown(
  channel: ExportChannelMeta,
  messages: ExportedMessageRecord[]
): string {
  const lines: string[] = [
    `# ${channel.title}`,
    '',
    `- **Channel ID:** \`${channel.id}\``,
    ...(channel.username ? [`- **Username:** @${channel.username.replace(/^@/, '')}`] : []),
    `- **Exported At:** ${channel.exported_at}`,
    `- **Total Messages:** ${messages.length}`,
    '',
    '---',
    '',
  ];

  for (const msg of messages) {
    const senderLabel =
      msg.sender.name ||
      (msg.sender.username ? `@${msg.sender.username}` : null) ||
      (msg.sender.id ? `User ${msg.sender.id}` : channel.title);

    lines.push(`## #${msg.id} — ${msg.date}`);
    const metaParts = [`**Sender:** ${escapeMarkdownInline(senderLabel)}`];
    if (msg.reply_to_msg_id) metaParts.push(`**Reply To:** #${msg.reply_to_msg_id}`);
    if (msg.views !== null) metaParts.push(`**Views:** ${msg.views}`);
    if (msg.forwards !== null) metaParts.push(`**Forwards:** ${msg.forwards}`);
    metaParts.push(`**SHA-256:** \`${msg.sha256.slice(0, 12)}\``);
    lines.push(metaParts.join(' · '));
    lines.push('');

    if (msg.media) {
      const mediaLabel = msg.media.filename || `${msg.media.type}_${msg.id}`;
      const sizeStr = msg.media.size_bytes > 0 ? ` (${formatBytes(msg.media.size_bytes)})` : '';
      if (msg.media.local_path) {
        const cleanRel = msg.media.local_path.replace(/\\/g, '/');
        if (msg.media.type === 'photo') {
          lines.push(`![${escapeMarkdownInline(mediaLabel)}](${cleanRel})`);
        } else {
          lines.push(`**Attachment [${msg.media.type}]:** [${escapeMarkdownInline(mediaLabel)}](${cleanRel})${sizeStr}`);
        }
      } else {
        lines.push(`**Attachment [${msg.media.type}]:** \`${mediaLabel}\`${sizeStr}`);
      }
      lines.push('');
    }

    if (msg.text && msg.text.trim()) {
      for (const textLine of msg.text.split(/\r?\n/)) {
        lines.push(`> ${textLine}`);
      }
      lines.push('');
    }

    if (msg.reactions.length > 0) {
      const reactStr = msg.reactions.map((r) => `${r.emoticon} ${r.count}`).join('  ');
      lines.push(`*Reactions:* ${reactStr}`);
      lines.push('');
    }

    lines.push('---');
    lines.push('');
  }

  return lines.join('\n');
}

export function renderExportHtml(
  channel: ExportChannelMeta,
  messages: ExportedMessageRecord[],
  members?: ExportedMemberRecord[]
): string {
  const embeddedPayload = safeJsonForScriptTag({
    channel,
    messages,
    members: members || [],
  });

  const typeCounts: Record<string, number> = {
    all: messages.length,
    photo: 0,
    video: 0,
    doc: 0,
    audio: 0,
    voice: 0,
    animation: 0,
    text: 0,
  };
  for (const m of messages) {
    const t = m.media ? m.media.type : 'text';
    typeCounts[t] = (typeCounts[t] || 0) + 1;
  }

  const filterButtonsHtml = (
    ['all', 'photo', 'video', 'doc', 'audio', 'voice', 'animation', 'text'] as const
  )
    .map(
      (t) =>
        `<button type="button" class="filter-btn${t === 'all' ? ' active' : ''}" data-type="${t}">${t.toUpperCase()} <span class="cnt">${
          typeCounts[t] || 0
        }</span></button>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(channel.title)} — MirrorGram Archive</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f14;
      --surface: #121923;
      --surface-2: #182230;
      --border: #253344;
      --text: #e6edf3;
      --muted: #8b9bb0;
      --accent: #56d4ff;
      --green: #7ee787;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif;
      line-height: 1.55;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: rgba(11, 15, 20, 0.94);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      padding: 16px 20px;
    }
    .wrap {
      max-width: 960px;
      margin: 0 auto;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 20px;
      color: var(--accent);
    }
    .meta {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }
    #mg-search {
      flex: 1 1 260px;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 14px;
    }
    #mg-search:focus {
      outline: 2px solid var(--accent);
      border-color: var(--accent);
    }
    .filters {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .filter-btn {
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 9px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .filter-btn.active {
      background: var(--surface-2);
      color: var(--accent);
      border-color: var(--accent);
    }
    .filter-btn .cnt {
      opacity: 0.75;
      margin-left: 3px;
    }
    main {
      padding: 20px;
    }
    #mg-status {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 14px;
    }
    .msg-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
      margin-bottom: 12px;
    }
    .msg-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .msg-id { color: var(--green); font-weight: 600; }
    .msg-sender { color: var(--accent); font-weight: 600; }
    .msg-text {
      white-space: pre-wrap;
      word-break: break-word;
      margin: 6px 0 8px;
      font-size: 14px;
    }
    .msg-media {
      margin: 8px 0;
      padding: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 13px;
    }
    .msg-media img, .msg-media video {
      max-width: 100%;
      max-height: 460px;
      display: block;
      margin-top: 8px;
      border-radius: 4px;
    }
    .msg-media a { color: var(--accent); text-decoration: none; }
    .msg-media a:hover { text-decoration: underline; }
    .msg-foot {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 11px;
      color: var(--muted);
      margin-top: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .react-chip {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 6px;
      color: var(--text);
    }
    .empty {
      text-align: center;
      color: var(--muted);
      padding: 40px 16px;
      border: 1px dashed var(--border);
      border-radius: 8px;
    }
  </style>
</head>
<body>
  <header>
    <div class="wrap">
      <h1>${escapeHtml(channel.title)}</h1>
      <div class="meta">Channel ID: ${escapeHtml(channel.id)}${
    channel.username ? ` · @${escapeHtml(channel.username.replace(/^@/, ''))}` : ''
  } · Messages: ${messages.length} · Exported: ${escapeHtml(channel.exported_at)}</div>
      <div class="controls">
        <input id="mg-search" type="search" placeholder="Search captions, senders, filenames, or #ID..." aria-label="Search messages" />
        <div class="filters" id="mg-filters">${filterButtonsHtml}</div>
      </div>
    </div>
  </header>
  <main class="wrap">
    <div id="mg-status"></div>
    <div id="mg-list"></div>
  </main>
  <script id="mg-export-data" type="application/json">${embeddedPayload}</script>
  <script>
    (function () {
      var dataEl = document.getElementById('mg-export-data');
      var payload = JSON.parse(dataEl.textContent || '{"messages":[]}');
      var allMessages = payload.messages || [];
      var listEl = document.getElementById('mg-list');
      var statusEl = document.getElementById('mg-status');
      var searchEl = document.getElementById('mg-search');
      var filtersEl = document.getElementById('mg-filters');
      var activeType = 'all';

      function safeMediaHref(rel) {
        if (!rel || typeof rel !== 'string') return null;
        var norm = rel.replace(/\\\\/g, '/');
        if (norm.indexOf('media/') !== 0 || norm.indexOf('..') !== -1) return null;
        return norm;
      }

      function render() {
        var q = (searchEl.value || '').trim().toLowerCase();
        var filtered = allMessages.filter(function (m) {
          var mType = m.media ? m.media.type : 'text';
          if (activeType !== 'all' && mType !== activeType) return false;
          if (!q) return true;
          var hay = [
            '#' + m.id,
            m.text || '',
            (m.sender && (m.sender.name || m.sender.username || m.sender.id)) || '',
            (m.media && m.media.filename) || '',
            m.sha256 || ''
          ].join(' ').toLowerCase();
          return hay.indexOf(q) !== -1;
        });

        statusEl.textContent = 'Showing ' + filtered.length + ' of ' + allMessages.length + ' message(s)' + (activeType !== 'all' ? ' [' + activeType + ']' : '');
        listEl.textContent = '';

        if (filtered.length === 0) {
          var empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = 'No messages match the current search or filter.';
          listEl.appendChild(empty);
          return;
        }

        var frag = document.createDocumentFragment();
        filtered.forEach(function (m) {
          var card = document.createElement('article');
          card.className = 'msg-card';
          card.id = 'msg-' + m.id;

          var head = document.createElement('div');
          head.className = 'msg-head';

          var left = document.createElement('span');
          var idSpan = document.createElement('span');
          idSpan.className = 'msg-id';
          idSpan.textContent = '#' + m.id;
          left.appendChild(idSpan);

          var senderText = (m.sender && (m.sender.name || (m.sender.username ? '@' + m.sender.username : m.sender.id))) || payload.channel.title;
          var sep = document.createTextNode(' · ');
          var senderSpan = document.createElement('span');
          senderSpan.className = 'msg-sender';
          senderSpan.textContent = senderText;
          left.appendChild(sep);
          left.appendChild(senderSpan);

          if (m.reply_to_msg_id) {
            left.appendChild(document.createTextNode(' · reply to #' + m.reply_to_msg_id));
          }

          var dateSpan = document.createElement('span');
          dateSpan.textContent = m.date;

          head.appendChild(left);
          head.appendChild(dateSpan);
          card.appendChild(head);

          if (m.media) {
            var mediaBox = document.createElement('div');
            mediaBox.className = 'msg-media';
            var label = document.createElement('div');
            label.textContent = '[' + m.media.type.toUpperCase() + '] ' + (m.media.filename || ('media_' + m.id)) + (m.media.size_bytes ? ' (' + m.media.size_bytes + ' bytes)' : '');
            mediaBox.appendChild(label);

            var href = safeMediaHref(m.media.local_path);
            if (href) {
              if (m.media.type === 'photo') {
                var img = document.createElement('img');
                img.src = href;
                img.alt = m.media.filename || ('photo_' + m.id);
                img.loading = 'lazy';
                mediaBox.appendChild(img);
              } else if (m.media.type === 'video' || m.media.type === 'animation') {
                var vid = document.createElement('video');
                vid.src = href;
                vid.controls = true;
                vid.preload = 'metadata';
                mediaBox.appendChild(vid);
              } else if (m.media.type === 'audio' || m.media.type === 'voice') {
                var aud = document.createElement('audio');
                aud.src = href;
                aud.controls = true;
                mediaBox.appendChild(aud);
              } else {
                var link = document.createElement('a');
                link.href = href;
                link.textContent = 'Open local file: ' + href;
                mediaBox.appendChild(link);
              }
            }
            card.appendChild(mediaBox);
          }

          if (m.text) {
            var body = document.createElement('div');
            body.className = 'msg-text';
            body.textContent = m.text;
            card.appendChild(body);
          }

          var foot = document.createElement('div');
          foot.className = 'msg-foot';
          if (Array.isArray(m.reactions)) {
            m.reactions.forEach(function (r) {
              var chip = document.createElement('span');
              chip.className = 'react-chip';
              chip.textContent = r.emoticon + ' ' + r.count;
              foot.appendChild(chip);
            });
          }
          var hashEl = document.createElement('span');
          hashEl.textContent = 'sha256:' + (m.sha256 || '').slice(0, 12);
          foot.appendChild(hashEl);
          card.appendChild(foot);

          frag.appendChild(card);
        });
        listEl.appendChild(frag);
      }

      searchEl.addEventListener('input', render);
      filtersEl.addEventListener('click', function (ev) {
        var btn = ev.target.closest('.filter-btn');
        if (!btn) return;
        activeType = btn.getAttribute('data-type') || 'all';
        filtersEl.querySelectorAll('.filter-btn').forEach(function (el) {
          el.classList.toggle('active', el === btn);
        });
        render();
      });

      render();
    })();
  </script>
</body>
</html>
`;
}

export function writeChatExport(options: {
  outputDir: string;
  format: ExportFormat;
  channel: ExportChannelMeta;
  messages: ExportedMessageRecord[];
  members?: ExportedMemberRecord[];
}): { outputPath: string; bytesWritten: number } {
  ensureOutputDirOrThrow(options.outputDir);

  let filename: string;
  let content: string;

  switch (options.format) {
    case 'json':
      filename = 'messages.json';
      content =
        JSON.stringify(
          {
            channel: options.channel,
            message_count: options.messages.length,
            messages: options.messages,
            ...(options.members ? { member_count: options.members.length, members: options.members } : {}),
          },
          null,
          2
        ) + '\n';
      break;
    case 'ndjson':
      filename = 'messages.ndjson';
      content =
        options.messages.map((m) => JSON.stringify(m)).join('\n') +
        (options.messages.length > 0 ? '\n' : '');
      break;
    case 'md':
      filename = 'archive.md';
      content = renderExportMarkdown(options.channel, options.messages);
      break;
    case 'html':
      filename = 'index.html';
      content = renderExportHtml(options.channel, options.messages, options.members);
      break;
  }

  const outputPath = path.join(options.outputDir, filename);
  const buf = Buffer.from(content, 'utf8');
  fs.writeFileSync(outputPath, buf);
  return { outputPath, bytesWritten: buf.length };
}

export function writeMembersExport(options: {
  outputDir: string;
  format: ExportFormat;
  channel: ExportChannelMeta;
  members: ExportedMemberRecord[];
}): { outputPath: string; bytesWritten: number } {
  ensureOutputDirOrThrow(options.outputDir);

  let filename: string;
  let content: string;

  if (options.format === 'ndjson') {
    filename = 'members.ndjson';
    content =
      options.members.map((m) => JSON.stringify(m)).join('\n') +
      (options.members.length > 0 ? '\n' : '');
  } else if (options.format === 'md') {
    filename = 'members.md';
    const rows = [
      `# Members — ${options.channel.title}`,
      '',
      `- **Channel ID:** \`${options.channel.id}\``,
      `- **Total Members:** ${options.members.length}`,
      `- **Exported At:** ${options.channel.exported_at}`,
      '',
      '| ID | Name | Username | Bot | Verified |',
      '| --- | --- | --- | --- | --- |',
      ...options.members.map((m) => {
        const name = [m.first_name, m.last_name].filter(Boolean).join(' ') || '—';
        const user = m.username ? `@${m.username}` : '—';
        return `| \`${m.id}\` | ${escapeMarkdownInline(name)} | ${escapeMarkdownInline(user)} | ${
          m.bot ? 'yes' : 'no'
        } | ${m.verified ? 'yes' : 'no'} |`;
      }),
      '',
    ];
    content = rows.join('\n');
  } else {
    filename = 'members.json';
    content =
      JSON.stringify(
        {
          channel: options.channel,
          member_count: options.members.length,
          members: options.members,
        },
        null,
        2
      ) + '\n';
  }

  const outputPath = path.join(options.outputDir, filename);
  const buf = Buffer.from(content, 'utf8');
  fs.writeFileSync(outputPath, buf);
  return { outputPath, bytesWritten: buf.length };
}

function extractReactionsFromMessage(msg: Api.Message): ExportedReaction[] {
  const results = (msg.reactions as { results?: Array<{ reaction?: unknown; count?: number }> } | undefined)
    ?.results;
  if (!Array.isArray(results)) return [];
  const out: ExportedReaction[] = [];
  for (const r of results) {
    const count = Number(r.count || 0);
    if (count <= 0) continue;
    const rx = r.reaction as { emoticon?: string; documentId?: unknown } | undefined;
    const emoticon = rx?.emoticon
      ? String(rx.emoticon)
      : rx?.documentId
        ? `custom:${String(rx.documentId)}`
        : 'reaction';
    out.push({ emoticon, count });
  }
  return out;
}

function extractSenderFromMessage(msg: Api.Message): ExportedSender {
  const sender = msg.sender as
    | { id?: unknown; firstName?: string; lastName?: string; title?: string; username?: string }
    | undefined;
  const fromId = msg.fromId as
    | { userId?: unknown; channelId?: unknown; chatId?: unknown }
    | undefined;

  const id =
    sender?.id !== undefined && sender.id !== null
      ? String(sender.id)
      : fromId?.userId !== undefined
        ? String(fromId.userId)
        : fromId?.channelId !== undefined
          ? String(fromId.channelId)
          : fromId?.chatId !== undefined
            ? String(fromId.chatId)
            : null;

  const fullName =
    sender?.title ||
    [sender?.firstName, sender?.lastName].filter(Boolean).join(' ') ||
    (msg.postAuthor ? String(msg.postAuthor) : null);

  return {
    id,
    name: fullName || null,
    username: sender?.username ? String(sender.username) : null,
  };
}

function extractReplyToId(msg: Api.Message): number | null {
  const reply = msg.replyTo as { replyToMsgId?: number } | undefined;
  return typeof reply?.replyToMsgId === 'number' ? reply.replyToMsgId : null;
}

function mapTelegramUserToMember(user: unknown): ExportedMemberRecord | null {
  const u = user as {
    id?: unknown;
    firstName?: string;
    lastName?: string;
    username?: string;
    phone?: string;
    bot?: boolean;
    verified?: boolean;
    scam?: boolean;
    fake?: boolean;
    status?: { className?: string };
  };
  if (!u || u.id === undefined || u.id === null) return null;
  return {
    id: String(u.id),
    first_name: u.firstName || null,
    last_name: u.lastName || null,
    username: u.username || null,
    phone: u.phone || null,
    bot: Boolean(u.bot),
    verified: Boolean(u.verified),
    scam: Boolean(u.scam),
    fake: Boolean(u.fake),
    status: u.status?.className || null,
  };
}

export function attachExportOptions(cmd: Command): Command {
  cmd
    .option('-s, --source <channel>', 'Source channel or group (ID, @username, t.me link, or fuzzy title)')
    .option('-u, --url <t.me_link>', 'Direct t.me channel or post link without prior DB registration')
    .option('--range <start-end>', 'Only export messages within an inclusive ID range (e.g. 1-500)')
    .option('--format <json|ndjson|md|html>', 'Output format: json, ndjson, md, or html (default: json)')
    .option('--with-media', 'Download matching media attachments into <output>/media/')
    .option('--members', 'Also export accessible group/channel member directory')
    .option('-o, --output <dir>', `Output directory (default: ${DEFAULT_EXPORT_DIR_TEMPLATE})`)
    .option('--threads <1-8>', `Parallel DC workers for --with-media (default: ${DEFAULT_DOWNLOAD_THREADS})`)
    .option('--offline', 'Skip live Telegram scan when combined with --dry-run');

  return attachFilterOptions(cmd);
}

async function resolveExportSource(
  cmdOpts: ExportCmdOptions,
  command: Command
): Promise<{
  sourceRecord: RawChannelRecord | null;
  externalLocator: string | null;
  range: MessageRange | undefined;
}> {
  const globalOpts = resolveGlobalOptions(command);
  let range: MessageRange | undefined;
  if (cmdOpts.range !== undefined) {
    range = parseMessageRange(cmdOpts.range);
  }

  const rawTarget = cmdOpts.url?.trim() || cmdOpts.source?.trim();
  if (!rawTarget) {
    const picked = await resolveOrPromptSavedChannel(undefined, {
      message: 'Select a channel or group to export:',
      globalOpts,
    });
    const rec = db.getChannel(Number(picked.channel.channel_id), picked.channel.channel_type);
    return { sourceRecord: rec, externalLocator: null, range };
  }

  const parsed = parseChannelInput(rawTarget);
  if (!range && 'messageId' in parsed && parsed.messageId) {
    range = { start: parsed.messageId, end: parsed.messageId };
  }

  const res = resolveChannelTarget(rawTarget);
  if (res.matched) {
    const rec = db.getChannel(Number(res.channel.channel_id), res.channel.channel_type);
    return { sourceRecord: rec, externalLocator: null, range };
  }
  if (res.ambiguous) {
    const picked = await resolveOrPromptSavedChannel(rawTarget, {
      message: 'Select the channel to export:',
      globalOpts,
    });
    const rec = db.getChannel(Number(picked.channel.channel_id), picked.channel.channel_type);
    return { sourceRecord: rec, externalLocator: null, range };
  }
  if (cmdOpts.url || res.externalLocator) {
    return { sourceRecord: null, externalLocator: res.externalLocator || rawTarget, range };
  }

  throw new CliExitError(
    `No saved channel matching "${rawTarget}" was found. Pass -u <t.me_link> for unregistered channels or run \`mirrorgram channel list\`.`
  );
}

export async function executeExportAction(
  rawCmdOpts: ExportCmdOptions,
  command: Command,
  membersOnly = false
): Promise<void> {
  const parentOpts =
    command.parent && command.parent.name() === 'export'
      ? command.parent.opts<ExportCmdOptions>()
      : {};
  const cmdOpts: ExportCmdOptions = { ...parentOpts, ...rawCmdOpts };
  const globalOpts = resolveGlobalOptions(command);
  const c = createColorizer(globalOpts.color);

  const format = parseExportFormat(cmdOpts.format);
  const threads = parseThreadsOption(cmdOpts.threads);
  const filter = compileMessageFilter(cmdOpts);

  await initializeCoreStorage();

  const { sourceRecord, externalLocator, range } = await resolveExportSource(cmdOpts, command);
  const channelTitle = sourceRecord?.title || externalLocator || cmdOpts.source || 'Channel';
  const channelId = sourceRecord ? sourceRecord.channel_id : 0;
  const outputDir = resolveExportOutputDir(cmdOpts.output, channelTitle, channelId);

  const activeAccounts = db
    .listAccountsRaw()
    .filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);

  if (globalOpts.dryRun && (cmdOpts.offline || activeAccounts.length === 0)) {
    const payload = {
      ok: true,
      dry_run: true,
      live_scan: false,
      mode: membersOnly ? 'members' : 'chat',
      channel_id: sourceRecord ? String(sourceRecord.channel_id) : null,
      channel: channelTitle,
      locator: externalLocator || (sourceRecord ? String(sourceRecord.channel_id) : null),
      format,
      output_dir: outputDir,
      with_media: Boolean(cmdOpts.withMedia && !membersOnly),
      include_members: Boolean(membersOnly || cmdOpts.members),
      range: range ?? null,
      filter: serializeFilterSummary(filter),
    };
    if (globalOpts.json) {
      emitJson(payload);
    } else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Export (${payload.mode}) for ${c.bold(channelTitle)} | format: ${c.cyan(
          format
        )} | output: ${c.dim(outputDir)}`
      );
    }
    return;
  }

  if (activeAccounts.length === 0) {
    throw new MissingPrerequisiteError('telegram_account', {
      message: 'No active Telegram accounts found. Sign in first with `mirrorgram auth login`.',
      actionLabel: 'export a Telegram chat',
    });
  }

  const pool = new Map<string, TelegramClient>();
  const abortController = new AbortController();
  const onSigInt = () => {
    writeLog(globalOpts, 'warn', 'Stopping export safely...');
    abortController.abort();
  };
  process.on('SIGINT', onSigInt);

  try {
    const locator = sourceRecord ? String(sourceRecord.channel_id) : externalLocator!;
    const reader = await withSpinner(
      `Connecting to "${channelTitle}" for export...`,
      () =>
        findWorkingAccountForChannel(locator, {
          requireCanPost: false,
          pool,
          persist: false,
        }),
      { json: globalOpts.json, color: globalOpts.color }
    );
    const resolvedChannel = sourceRecord || reader.channel;
    const finalOutputDir = resolveExportOutputDir(
      cmdOpts.output,
      resolvedChannel.title,
      resolvedChannel.channel_id
    );
    ensureOutputDirOrThrow(finalOutputDir);
    const channelMeta: ExportChannelMeta = {
      id: String(resolvedChannel.channel_id),
      title: resolvedChannel.title,
      username: resolvedChannel.username || null,
      exported_at: new Date().toISOString(),
    };

    let members: ExportedMemberRecord[] | undefined;
    if (membersOnly || cmdOpts.members) {
      members = [];
      try {
        const participants = await withSpinner(
          `Fetching accessible members for "${resolvedChannel.title}"...`,
          () => reader.client.getParticipants(reader.peer, { limit: 10000 }),
          { json: globalOpts.json, color: globalOpts.color }
        );
        for (const pUser of participants) {
          const mapped = mapTelegramUserToMember(pUser);
          if (mapped) members.push(mapped);
        }
      } catch (err) {
        if (membersOnly) {
          throw new CliExitError(
            `Unable to fetch members for "${resolvedChannel.title}": ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
        writeLog(
          globalOpts,
          'warn',
          `Member directory unavailable (${err instanceof Error ? err.message : String(err)}); continuing with chat messages.`
        );
      }
    }

    if (membersOnly) {
      if (globalOpts.dryRun) {
        const payload = {
          ok: true,
          dry_run: true,
          live_scan: true,
          mode: 'members',
          channel_id: channelMeta.id,
          channel: channelMeta.title,
          format,
          output_dir: finalOutputDir,
          member_count: members?.length || 0,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'success',
            `[dry-run] Would export ${payload.member_count} member(s) from "${channelMeta.title}" to ${finalOutputDir}`
          );
        }
        return;
      }

      const written = writeMembersExport({
        outputDir: finalOutputDir,
        format,
        channel: channelMeta,
        members: members || [],
      });
      const payload = {
        ok: true,
        mode: 'members',
        channel_id: channelMeta.id,
        channel: channelMeta.title,
        format,
        member_count: members?.length || 0,
        output_path: written.outputPath,
        bytes_written: written.bytesWritten,
      };
      if (globalOpts.json) emitJson(payload);
      else {
        writeLog(
          globalOpts,
          'success',
          `Exported ${payload.member_count} member(s) to ${c.cyan(written.outputPath)}`
        );
      }
      return;
    }

    // Collect messages
    const exportedMessages: ExportedMessageRecord[] = [];
    const mediaDir = path.join(finalOutputDir, 'media');
    let downloadedMediaCount = 0;

    const processMessage = async (msg: Api.Message) => {
      const meta = extractFilterableFromTelegramMessage(msg);
      if (!matchesMessageFilter(meta, filter)) return;

      const hasMedia = meta.type !== 'text';
      let localRelPath: string | null = null;
      let mediaSha256FilePath: string | null = null;

      if (hasMedia && cmdOpts.withMedia && !globalOpts.dryRun) {
        fs.mkdirSync(mediaDir, { recursive: true });
        const safeName = sanitizePathSegment(
          meta.filename || `${meta.type}_${msg.id}.${meta.ext || 'bin'}`,
          `${meta.type}_${msg.id}.${meta.ext || 'bin'}`
        );
        const diskName = `${msg.id}_${safeName}`;
        const destFile = path.join(mediaDir, diskName);

        try {
          const { sources, totalBytes } = await createTelegramSwarmSources({
            accounts: [reader.account],
            channel: resolvedChannel,
            msgId: msg.id,
            pool,
            onWarning: (w) => writeLog(globalOpts, 'warn', w),
          });
          if (totalBytes > 0) {
            await downloadFileSwarm({
              totalBytes,
              destPath: destFile,
              sources,
              threads,
              signal: abortController.signal,
            });
          } else {
            const partPath = `${destFile}.part`;
            await reader.client.downloadMedia(msg, { outputFile: partPath });
            fs.renameSync(partPath, destFile);
          }
          localRelPath = `media/${diskName}`;
          mediaSha256FilePath = destFile;
          downloadedMediaCount++;
        } catch (err) {
          writeLog(
            globalOpts,
            'warn',
            `Could not download media for #${msg.id}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      const mimeType =
        msg.document instanceof Api.Document
          ? msg.document.mimeType || null
          : msg.photo instanceof Api.Photo
            ? 'image/jpeg'
            : null;

      const baseRecord: Omit<ExportedMessageRecord, 'sha256'> = {
        id: msg.id,
        date: new Date(meta.dateEpochSec * 1000).toISOString(),
        date_unix: meta.dateEpochSec,
        sender: extractSenderFromMessage(msg),
        reply_to_msg_id: extractReplyToId(msg),
        grouped_id: msg.groupedId ? String(msg.groupedId) : null,
        text: meta.caption,
        views: typeof msg.views === 'number' ? msg.views : null,
        forwards: typeof msg.forwards === 'number' ? msg.forwards : null,
        reactions: extractReactionsFromMessage(msg),
        media: hasMedia
          ? {
              type: meta.type,
              filename: meta.filename,
              ext: meta.ext,
              mime_type: mimeType,
              size_bytes: meta.sizeBytes,
              local_path: localRelPath,
            }
          : null,
      };

      const sha256 = mediaSha256FilePath
        ? computeFileSha256(mediaSha256FilePath)
        : computeMessageFingerprint(baseRecord);

      exportedMessages.push({ ...baseRecord, sha256 });
    };

    if (range && range.start === range.end) {
      const single = await reader.client.getMessages(reader.peer, { ids: [range.start] });
      const msg = single[0];
      if (msg instanceof Api.Message) {
        await processMessage(msg);
      }
    } else {
      const offsetId = range ? Math.max(0, range.start - 1) : 0;
      for await (const msg of reader.client.iterMessages(reader.peer, {
        offsetId,
        reverse: true,
      })) {
        if (abortController.signal.aborted) break;
        if (!(msg instanceof Api.Message)) continue;
        if (range && msg.id < range.start) continue;
        if (range && msg.id > range.end) break;
        await processMessage(msg);
      }
    }

    if (globalOpts.dryRun) {
      const payload = {
        ok: true,
        dry_run: true,
        live_scan: true,
        mode: 'chat',
        channel_id: channelMeta.id,
        channel: channelMeta.title,
        format,
        output_dir: finalOutputDir,
        message_count: exportedMessages.length,
        member_count: members?.length ?? null,
        with_media: Boolean(cmdOpts.withMedia),
      };
      if (globalOpts.json) emitJson(payload);
      else {
        writeLog(
          globalOpts,
          'success',
          `[dry-run] Would export ${exportedMessages.length} message(s) (${format}) from "${channelMeta.title}" to ${finalOutputDir}`
        );
      }
      return;
    }

    const exportStartedAt = Date.now();
    const written = writeChatExport({
      outputDir: finalOutputDir,
      format,
      channel: channelMeta,
      messages: exportedMessages,
      members,
    });

    let membersOutputPath: string | null = null;
    if (cmdOpts.members && members) {
      const mRes = writeMembersExport({
        outputDir: finalOutputDir,
        format,
        channel: channelMeta,
        members,
      });
      membersOutputPath = mRes.outputPath;
    }

    const payload = {
      ok: true,
      mode: 'chat',
      channel_id: channelMeta.id,
      channel: channelMeta.title,
      format,
      output_dir: finalOutputDir,
      output_path: written.outputPath,
      bytes_written: written.bytesWritten,
      message_count: exportedMessages.length,
      downloaded_media_count: downloadedMediaCount,
      member_count: members?.length ?? null,
      members_output_path: membersOutputPath,
    };

    if (globalOpts.json) {
      emitJson(payload);
    } else {
      printScorecard({
        title: `Export (${format})`,
        saved: exportedMessages.length,
        skipped: 0,
        failed: 0,
        totalBytes: written.bytesWritten,
        elapsedMs: Date.now() - exportStartedAt,
        outputPath: written.outputPath,
        json: globalOpts.json,
        color: globalOpts.color,
      });
    }
  } finally {
    process.off('SIGINT', onSigInt);
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
  }
}

export function registerExportRunCommand(exportCmd: Command): void {
  const runCmd = exportCmd
    .command('run')
    .description('Export Telegram chat history and optional media/members to json, ndjson, md, or html');

  attachExportOptions(runCmd).action((opts: ExportCmdOptions, cmd: Command) =>
    executeExportAction(opts, cmd, false)
  );
}

export function registerExportMembersCommand(exportCmd: Command): void {
  exportCmd
    .command('members')
    .description('Export accessible members/participants of a Telegram group or channel')
    .option('-s, --source <channel>', 'Source channel or group (ID, @username, t.me link, or fuzzy title)')
    .option('-u, --url <t.me_link>', 'Direct t.me channel/group link')
    .option('--format <json|ndjson|md|html>', 'Output format: json, ndjson, or md (default: json)')
    .option('-o, --output <dir>', `Output directory (default: ${DEFAULT_EXPORT_DIR_TEMPLATE})`)
    .option('--offline', 'Skip live Telegram scan when combined with --dry-run')
    .action((opts: ExportCmdOptions, cmd: Command) => executeExportAction(opts, cmd, true));
}
