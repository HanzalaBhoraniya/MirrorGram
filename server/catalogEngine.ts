import fs from 'fs';
import path from 'path';
import type PDFKit from 'pdfkit';
import { Api, TelegramClient } from 'telegram';
import { CustomFile } from 'telegram/client/uploads.js';
import type { PdfCatalogFile } from '../src/types.ts';
import {
  type AccountRecord,
  type RawChannelRecord,
  db,
  rawChannelIdFromMarked,
} from './db.ts';
import { jobManager } from './jobManager.ts';
import { PDF_DIR, TEMP_FOLDER, ensureWorkspaceDirs } from './paths.ts';
import { sliceUtf16Safe } from './rebrand.ts';
import {
  accountDisplayName,
  classifyTelegramError,
  createTelegramClient,
  ensureConnected,
  extractFloodSeconds,
  findWorkingAccountForChannel,
  inspectRightsFromEntity,
  markedChannelIdFromEntity,
  resolveChannelForAccount,
} from './telegramClient.ts';
import { chooseLinkedChannel } from './channelReuse.ts';

export function isImageMessage(msg: Api.Message, strictPhotosOnly: boolean): boolean {
  if (!msg || (msg as unknown as { className?: string }).className === 'MessageService') return false;
  if (msg.photo) return true;
  if (strictPhotosOnly) return false;
  if (msg.document instanceof Api.Document) {
    const mime = (msg.document.mimeType || '').toLowerCase();
    if (mime.startsWith('image/')) return true;
    for (const attr of msg.document.attributes || []) {
      if (attr instanceof Api.DocumentAttributeFilename) {
        const lower = (attr.fileName || '').toLowerCase();
        if (/\.(jpg|jpeg|png|webp|heic|heif|bmp|tiff|jfif)$/.test(lower)) return true;
      }
    }
  }
  return false;
}

export function getPostDirectLink(entity: Api.Channel, markedId: number, msgId: number): string {
  if (entity.username) {
    return `https://t.me/${entity.username}/${msgId}`;
  }
  const raw = rawChannelIdFromMarked(markedId).toString();
  return `https://t.me/c/${raw}/${msgId}`;
}

export function listGeneratedPdfs(): PdfCatalogFile[] {
  ensureWorkspaceDirs();
  return fs
    .readdirSync(PDF_DIR)
    .filter((f) => f.toLowerCase().endsWith('.pdf'))
    .map((filename) => {
      const st = fs.statSync(path.join(PDF_DIR, filename));
      return { filename, size_bytes: st.size, created_at: Math.floor(st.mtimeMs / 1000) };
    })
    .sort((a, b) => b.created_at - a.created_at);
}

function getImageTempExtension(msg: Api.Message): string {
  if (msg.document instanceof Api.Document) {
    const mime = (msg.document.mimeType || '').toLowerCase();
    if (mime.includes('png')) return '.png';
    if (mime.includes('webp')) return '.webp';
    if (mime.includes('gif')) return '.gif';
    if (mime.includes('bmp')) return '.bmp';
    for (const attr of msg.document.attributes || []) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        const ext = path.extname(attr.fileName).toLowerCase();
        if (/^\.(jpg|jpeg|png|webp|gif|bmp|heic|heif|tiff|jfif)$/.test(ext)) return ext;
      }
    }
  }
  return '.jpg';
}

export function buildTruncatedListCaption(orig: string, postLink: string): string {
  const footer = `View in Backup: ${postLink}`;
  if (!orig) return sliceUtf16Safe(footer, 1024);
  const full = `${orig}\n\n${footer}`;
  if (full.length <= 1024) return full;
  const maxBody = Math.max(20, 1024 - footer.length - 5);
  return `${sliceUtf16Safe(orig, maxBody).trimEnd()}...\n\n${footer}`;
}

function findUnicodeFontPath(): string | null {
  const candidates = [
    'C:\\Windows\\Fonts\\segoeui.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {
      // skip
    }
  }
  return null;
}

// ---------------- OPTION 14: POPULATE & CREATE IMAGE LIST CHANNEL ----------------

export async function populateListChannelFromDestination(params: {
  destChan: RawChannelRecord;
  targetChan: RawChannelRecord;
  strictPhotosOnly: boolean;
  resetProgress?: boolean;
  signal: AbortSignal;
  pool?: Map<string, TelegramClient>;
}): Promise<number> {
  const { destChan, targetChan, strictPhotosOnly, resetProgress, signal } = params;
  const dstId = Number(destChan.channel_id);
  const targetId = Number(targetChan.channel_id);

  if (resetProgress) {
    db.clearProgress(dstId, targetId);
    jobManager.log('info', `Reset list progress for "${targetChan.title}". Indexing from post #1.`);
  }
  db.linkChannels(dstId, targetId, 'image_list');

  const ownsPool = !params.pool;
  const pool = params.pool || new Map<string, TelegramClient>();
  try {
    const reader = await findWorkingAccountForChannel(destChan, { requireCanPost: false, pool });

    // Discover posting-capable accounts for targetChan (primary + optional standby)
    const posterRoutes: Array<{
      phone: string;
      client: TelegramClient;
      peer: Api.InputPeerChannel;
      label: string;
      cooldownUntil: number;
    }> = [];

    const checkAccountForTarget = async (acc: AccountRecord) => {
      let c = pool.get(acc.phone);
      if (!c) {
        c = createTelegramClient(acc);
        pool.set(acc.phone, c);
      }
      await ensureConnected(c);
      const { peer, entity } = await resolveChannelForAccount(c, acc, targetChan);
      if (inspectRightsFromEntity(entity).can_post) {
        posterRoutes.push({
          phone: acc.phone,
          client: c,
          peer,
          label: accountDisplayName(acc),
          cooldownUntil: 0,
        });
      }
    };

    try {
      await checkAccountForTarget(reader.account);
    } catch {
      // reader may not have access to targetChan
    }

    for (const acc of db.listAccountsRaw()) {
      if (acc.phone === reader.account.phone || acc.account_status === 'logged_out') continue;
      try {
        await checkAccountForTarget(acc);
        if (posterRoutes.length >= 2) break;
      } catch {
        // skip
      }
    }

    if (posterRoutes.length === 0) {
      throw new Error(`No connected account has permission to post in "${targetChan.title}".`);
    }

    let activeRouteIdx = 0;
    let indexedCount = 0;
    const { done: processedSet, cursor } = db.loadProgress(dstId, targetId);
    const seenAlbums = db.loadIndexedAlbums(dstId, targetId);

    const selectReadyPosterRoute = async () => {
      while (!signal.aborted) {
        if (posterRoutes.length === 0) {
          throw new Error(`No connected account can post in "${targetChan.title}".`);
        }
        const now = Date.now();
        for (let offset = 0; offset < posterRoutes.length; offset++) {
          const idx = (activeRouteIdx + offset) % posterRoutes.length;
          if (posterRoutes[idx].cooldownUntil <= now) {
            activeRouteIdx = idx;
            return posterRoutes[idx];
          }
        }
        const earliest = Math.min(...posterRoutes.map((r) => r.cooldownUntil));
        const waitMs = Math.max(500, earliest - now);
        await jobManager.sleepWithAbort(waitMs, signal, `List upload accounts cooling down (${Math.ceil(waitMs / 1000)}s)`);
      }
      throw new Error('Job aborted');
    };

    jobManager.update({
      phase: 'Indexing Image List Channel',
      action: `Scanning "${destChan.title}" past post #${cursor.toLocaleString()}...`,
      overall_done: processedSet.size,
    }, true);

    for await (const msg of reader.client.iterMessages(reader.peer, { offsetId: cursor, reverse: true })) {
      if (signal.aborted) break;
      if (!(msg instanceof Api.Message) || processedSet.has(msg.id)) continue;

      if (!isImageMessage(msg, strictPhotosOnly)) {
        db.upsertTransferRecord({
          source_id: dstId,
          dest_id: targetId,
          msg_id: msg.id,
          status: 'skipped_no_file',
          detail: strictPhotosOnly ? 'Not a native photo' : 'Not an image',
        });
        processedSet.add(msg.id);
        db.setCursor(dstId, targetId, msg.id);
        continue;
      }

      const gid = msg.groupedId ? msg.groupedId.toString() : null;
      if (gid && seenAlbums.has(gid)) {
        db.upsertTransferRecord({
          source_id: dstId,
          dest_id: targetId,
          msg_id: msg.id,
          status: 'skipped_service',
          detail: `album_duplicate:${gid}`,
        });
        processedSet.add(msg.id);
        db.setCursor(dstId, targetId, msg.id);
        continue;
      }

      const postLink = getPostDirectLink(reader.entity, dstId, msg.id);
      const orig = (msg.message || '').trim();
      const newCaption = buildTruncatedListCaption(orig, postLink);

      const ext = getImageTempExtension(msg);
      const tempFile = path.join(
        TEMP_FOLDER,
        `list_img_${dstId}_${targetId}_${msg.id}_${Date.now()}${ext}`
      );
      let downloaded = false;
      let downloadAttempts = 0;

      try {
        // Stage 1: Download once per image post (do not re-download on upload retries)
        while (!downloaded && !signal.aborted) {
          try {
            await ensureConnected(reader.client);
            if (fs.existsSync(tempFile)) fs.rmSync(tempFile, { force: true });
            await reader.client.downloadMedia(msg, { outputFile: tempFile });
            if (!fs.existsSync(tempFile) || fs.statSync(tempFile).size === 0) {
              throw new Error('Telegram returned an empty image download.');
            }
            downloaded = true;
          } catch (err) {
            if (signal.aborted) break;
            const waitSec = extractFloodSeconds(err);
            if (waitSec) {
              await jobManager.sleepWithAbort(
                (waitSec + 3) * 1000,
                signal,
                `List download pacing (${waitSec}s)`
              );
              continue;
            }

            const errorKind = classifyTelegramError(err);
            const detail = err instanceof Error ? err.message : String(err);
            if (errorKind === 'permission' || errorKind === 'fatal_auth') {
              db.upsertTransferRecord({
                source_id: dstId,
                dest_id: targetId,
                msg_id: msg.id,
                status: errorKind === 'permission' ? 'failed_permission' : 'failed_auth',
                detail: `Could not read source post #${msg.id}: ${detail}`,
              });
              throw new Error(
                `Could not read post #${msg.id} from "${destChan.title}": ${detail}. ` +
                  'The post was not marked complete.'
              );
            }

            downloadAttempts++;
            if (downloadAttempts >= 5) {
              db.upsertTransferRecord({
                source_id: dstId,
                dest_id: targetId,
                msg_id: msg.id,
                status: errorKind === 'transient' ? 'failed_transient' : 'failed_unknown',
                detail: `Source download failed without marking the post complete: ${detail}`,
              });
              throw new Error(
                `Could not download post #${msg.id} from "${destChan.title}": ${detail}. ` +
                  'The post was not marked complete and will be retried on the next run.'
              );
            }

            await jobManager.sleepWithAbort(
              Math.min(30_000, 2000 * downloadAttempts),
              signal,
              `List download retry ${downloadAttempts}/5`
            );
          }
        }

        if (!downloaded || signal.aborted) {
          break;
        }

        // Stage 2: Upload the downloaded file with per-route cooldown tracking
        let sent = false;
        let routeAttempts = 0;

        while (!sent && !signal.aborted) {
          const route = await selectReadyPosterRoute();
          try {
            await ensureConnected(route.client);
            await route.client.sendFile(route.peer, {
              file: tempFile,
              caption: newCaption,
              formattingEntities: [],
            });
          } catch (err) {
            if (signal.aborted) break;
            const waitSec = extractFloodSeconds(err);
            if (waitSec) {
              route.cooldownUntil = Date.now() + (waitSec + 3) * 1000;
              if (posterRoutes.length > 1) {
                activeRouteIdx = (activeRouteIdx + 1) % posterRoutes.length;
                jobManager.log(
                  'warn',
                  `FloodWait ${waitSec}s on ${route.label} — cooling down and checking alternate route.`
                );
                continue;
              }
              await jobManager.sleepWithAbort((waitSec + 3) * 1000, signal, `List pacing (${waitSec}s)`);
              continue;
            }

            const errorKind = classifyTelegramError(err);
            const detail = err instanceof Error ? err.message : String(err);

            if (errorKind === 'permission' || errorKind === 'fatal_auth') {
              const failedRoute = posterRoutes.splice(activeRouteIdx, 1)[0];
              jobManager.log(
                'warn',
                `${failedRoute?.label || 'Posting account'} cannot post in "${targetChan.title}": ${detail}`
              );
              if (posterRoutes.length === 0) {
                db.upsertTransferRecord({
                  source_id: dstId,
                  dest_id: targetId,
                  msg_id: msg.id,
                  status: errorKind === 'permission' ? 'failed_permission' : 'failed_auth',
                  detail: `No usable posting account for "${targetChan.title}": ${detail}`,
                });
                throw new Error(
                  `No connected account can post in "${targetChan.title}". Fix channel permissions and rerun the job.`
                );
              }
              activeRouteIdx = activeRouteIdx % posterRoutes.length;
              routeAttempts = 0;
              continue;
            }

            routeAttempts++;
            if (routeAttempts >= 5) {
              db.upsertTransferRecord({
                source_id: dstId,
                dest_id: targetId,
                msg_id: msg.id,
                status: errorKind === 'transient' ? 'failed_transient' : 'failed_unknown',
                detail: `List indexing stopped without marking post #${msg.id} complete: ${detail}`,
              });
              throw new Error(
                `Could not index post #${msg.id} in "${targetChan.title}": ${detail}. ` +
                  'The post was not marked complete and will be retried on the next run.'
              );
            }

            if (posterRoutes.length > 1 && routeAttempts % 2 === 0) {
              activeRouteIdx = (activeRouteIdx + 1) % posterRoutes.length;
            }
            await jobManager.sleepWithAbort(
              Math.min(30_000, 2000 * routeAttempts),
              signal,
              `List indexing retry ${routeAttempts}/5`
            );
            continue;
          }

          sent = true;
          routeAttempts = 0;
          indexedCount++;
          if (gid) seenAlbums.add(gid);
          processedSet.add(msg.id);
          db.upsertTransferRecord({
            source_id: dstId,
            dest_id: targetId,
            msg_id: msg.id,
            status: 'completed',
            detail: gid ? `album:${gid}` : 'list_catalog_indexed',
            method: 'list_catalog',
          });
          db.setCursor(dstId, targetId, msg.id);
          jobManager.update({
            overall_done: processedSet.size,
            relayed_count: indexedCount,
            action: `[${route.label}] Indexed post #${msg.id} (${indexedCount} new)`,
          });
          await jobManager.sleepWithAbort(1000 + Math.random() * 800, signal);
        }
      } finally {
        if (fs.existsSync(tempFile)) {
          fs.rmSync(tempFile, { force: true });
        }
      }
    }

    return indexedCount;
  } finally {
    if (ownsPool) {
      for (const c of pool.values()) {
        await c.disconnect().catch(() => {});
      }
    }
  }
}

export async function createBroadcastChannelSafe(
  client: TelegramClient,
  title: string,
  about: string,
  signal: AbortSignal
): Promise<Api.Channel> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await client.invoke(
        new Api.channels.CreateChannel({
          title,
          about,
          broadcast: true,
          megagroup: false,
        })
      );
      const chats = (res as { chats?: Api.TypeChat[] }).chats || [];
      const created = chats.find((c) => c instanceof Api.Channel) as Api.Channel | undefined;
      if (!created) throw new Error('Telegram did not return created channel entity.');
      return created;
    } catch (err) {
      const waitSec = extractFloodSeconds(err);
      if (waitSec) {
        await jobManager.sleepWithAbort((waitSec + 2) * 1000, signal, `Channel creation pacing (${waitSec}s)`);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Could not create channel "${title}" after multiple attempts.`);
}

export async function promoteOtherAccountsToCoAdmin(
  creatorClient: TelegramClient,
  creatorPhone: string,
  channelEntity: Api.Channel,
  markedId: number,
  title: string,
  pool: Map<string, TelegramClient>,
  signal: AbortSignal
): Promise<void> {
  const others = db
    .listAccountsRaw()
    .filter((a) => a.phone !== creatorPhone && a.account_status !== 'logged_out');

  const automationRights = new Api.ChatAdminRights({
    changeInfo: false,
    postMessages: true,
    editMessages: true,
    deleteMessages: false,
    banUsers: false,
    inviteUsers: true,
    pinMessages: true,
    addAdmins: false,
    manageCall: false,
  });

  for (const alt of others) {
    if (signal.aborted) break;
    let importedTempContact: Api.InputUser | null = null;
    try {
      let altClient = pool.get(alt.phone);
      if (!altClient) {
        altClient = createTelegramClient(alt);
        pool.set(alt.phone, altClient);
      }
      await ensureConnected(altClient);
      const meAlt = (await altClient.getMe()) as Api.User;
      let inputUser: Api.TypeInputPeer | Api.TypeInputUser | null = null;

      if (meAlt.username) {
        try {
          inputUser = await creatorClient.getInputEntity(`@${meAlt.username}`);
        } catch {
          inputUser = null;
        }
      }

      if (!inputUser) {
        try {
          inputUser = await creatorClient.getInputEntity(meAlt.id);
        } catch {
          // Try temporarily importing phone contact so creatorClient learns alt's accessHash
          try {
            const imported = await creatorClient.invoke(
              new Api.contacts.ImportContacts({
                contacts: [
                  new Api.InputPhoneContact({
                    clientId: BigInt(Date.now()) as unknown as Api.long,
                    phone: alt.phone,
                    firstName: meAlt.firstName || 'Backup',
                    lastName: meAlt.lastName || 'CoAdmin',
                  }),
                ],
              })
            );
            const foundUser = (imported.users || []).find(
              (u): u is Api.User => u instanceof Api.User && String(u.id) === String(meAlt.id)
            );
            if (foundUser && foundUser.accessHash) {
              const resolvedContact = new Api.InputUser({
                userId: foundUser.id,
                accessHash: foundUser.accessHash,
              });
              inputUser = resolvedContact;
              importedTempContact = resolvedContact;
            }
          } catch {
            // Fall through to invite-link join below
          }
        }
      }

      // If still unresolved (no username & private phone), have alt join via invite link first
      if (!inputUser) {
        try {
          const exported = await creatorClient.invoke(
            new Api.messages.ExportChatInvite({ peer: channelEntity })
          );
          const link = (exported as { link?: string })?.link || '';
          const hashMatch = link.match(/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/);
          if (hashMatch) {
            await altClient.invoke(new Api.messages.ImportChatInvite({ hash: hashMatch[1] })).catch(() => {});
            const participants = await creatorClient.getParticipants(channelEntity, { limit: 20 });
            const matched = participants.find((u) => String(u.id) === String(meAlt.id));
            if (matched && matched.accessHash) {
              inputUser = new Api.InputUser({
                userId: matched.id,
                accessHash: matched.accessHash,
              });
            }
          }
        } catch {
          // ignore
        }
      }

      if (!inputUser) {
        jobManager.log(
          'warn',
          `Could not auto-promote ${accountDisplayName(alt)} in "${title}" (set a Telegram @username or add as contact to enable automatic Co-Admin promotion).`
        );
        continue;
      }

      try {
        await creatorClient.invoke(
          new Api.channels.InviteToChannel({ channel: channelEntity, users: [inputUser] })
        );
      } catch {
        // Already participant or invite handled
      }

      for (let i = 0; i < 3; i++) {
        try {
          await creatorClient.invoke(
            new Api.channels.EditAdmin({
              channel: channelEntity,
              userId: inputUser,
              adminRights: automationRights,
              rank: 'Co-Admin',
            })
          );
          break;
        } catch (err) {
          const w = extractFloodSeconds(err);
          if (w) await jobManager.sleepWithAbort((w + 2) * 1000, signal, `Admin promotion pacing (${w}s)`);
          else break;
        }
      }

      const altPeer = await altClient.getInputEntity(channelEntity);
      if (altPeer instanceof Api.InputPeerChannel) {
        const inputChannel = new Api.InputChannel({
          channelId: altPeer.channelId,
          accessHash: altPeer.accessHash,
        });
        const fresh = await altClient.invoke(
          new Api.channels.GetChannels({ id: [inputChannel] })
        );
        const freshEntity = fresh.chats.find(
          (chat): chat is Api.Channel => chat instanceof Api.Channel
        );
        const altEntity = freshEntity || ((await altClient.getEntity(altPeer)) as Api.Channel);
        const rights = inspectRightsFromEntity(altEntity);
        db.saveChannelAccess({
          account_phone: alt.phone,
          channel_id: markedId,
          channel_type: 'destination',
          access_hash: altPeer.accessHash.toString(),
          title,
          can_read: rights.can_read,
          can_post: rights.can_post,
          is_admin: rights.is_admin,
          is_owner: rights.is_owner,
          access_state: 'verified',
          permission_detail: rights as unknown as Record<string, unknown>,
        });
        jobManager.log(
          rights.is_admin ? 'info' : 'warn',
          `${rights.is_admin ? 'Promoted' : 'Promotion incomplete for'} ${accountDisplayName(alt)} in "${title}".`
        );
      } else {
        jobManager.log('warn', `Could not verify ${accountDisplayName(alt)} in "${title}".`);
      }
    } catch (err) {
      jobManager.log(
        'warn',
        `Co-Admin promotion skipped for ${accountDisplayName(alt)} in "${title}": ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      if (importedTempContact) {
        await creatorClient
          .invoke(new Api.contacts.DeleteContacts({ id: [importedTempContact] }))
          .catch(() => {});
      }
    }
  }
}

export async function runCreateImageListChannelJob(params: {
  target: string; // channel_id or outside locator
  strictPhotosOnly: boolean;
  resetProgress: boolean;
  signal: AbortSignal;
}): Promise<string> {
  const { target, strictPhotosOnly, resetProgress, signal } = params;
  const pool = new Map<string, TelegramClient>();
  try {
    jobManager.update({ phase: 'Preparing List Channel', action: 'Resolving target channel...' }, true);
    const resolved = await findWorkingAccountForChannel(target, { requireCanPost: false, pool, persist: false });
    const sourceId = Number(resolved.channel.channel_id);
    const listTitle = `${resolved.channel.title} list`;
    const linkedLists = db.getKnownListChannels(sourceId);
    const linkedChoice = chooseLinkedChannel(linkedLists, listTitle, true);

    if (linkedChoice.kind === 'ambiguous') {
      throw new Error(
        `More than one list channel is explicitly linked to "${resolved.channel.title}". ` +
          'Unlink or remove the extra list channel before running this job again.'
      );
    }

    let listEntity: Api.Channel;
    if (linkedChoice.kind === 'reuse') {
      const linked = await resolveChannelForAccount(
        resolved.client,
        resolved.account,
        linkedChoice.channel
      );
      listEntity = linked.entity;
      jobManager.log('info', `Reusing explicitly linked list channel "${listEntity.title}".`);
    } else {
      jobManager.update({ action: `Creating broadcast channel "${listTitle}"...` });
      listEntity = await createBroadcastChannelSafe(
        resolved.client,
        listTitle,
        `Official Image Index & Directory for ${resolved.channel.title}`,
        signal
      );
      jobManager.log('success', `Created catalog channel "${listTitle}".`);
    }

    const rights = inspectRightsFromEntity(listEntity);
    if (!rights.can_read || !rights.can_post) {
      throw new Error(
        `The selected account cannot post in list channel "${listEntity.title}". ` +
          'Grant posting rights or link a different list channel.'
      );
    }

    const listMarkedId = markedChannelIdFromEntity(listEntity);
    if (listMarkedId === null) throw new Error('Failed to determine marked channel ID.');
    const actualTitle = listEntity.title || listTitle;

    db.addChannel(listMarkedId, actualTitle, 'destination', listEntity.username || null);
    db.saveChannelAccess({
      account_phone: resolved.account.phone,
      channel_id: listMarkedId,
      channel_type: 'destination',
      access_hash: (listEntity.accessHash || 0).toString(),
      title: actualTitle,
      can_read: rights.can_read,
      can_post: rights.can_post,
      is_admin: rights.is_admin,
      is_owner: rights.is_owner,
      access_state: 'verified',
      permission_detail: rights as unknown as Record<string, unknown>,
    });
    db.linkChannels(sourceId, listMarkedId, 'image_list');

    if (rights.is_admin || rights.is_owner) {
      await promoteOtherAccountsToCoAdmin(
        resolved.client,
        resolved.account.phone,
        listEntity,
        listMarkedId,
        actualTitle,
        pool,
        signal
      );
    } else {
      jobManager.log('warn', `Skipping Co-Admin promotion in "${actualTitle}": account is not an admin.`);
    }

    const targetChan = db.getChannel(listMarkedId, 'destination')!;
    const indexed = await populateListChannelFromDestination({
      destChan: resolved.channel,
      targetChan,
      strictPhotosOnly,
      resetProgress,
      signal,
      pool,
    });

    return `Image List Channel "${actualTitle}" updated with ${indexed} new image post(s).`;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}

// ---------------- OPTION 15: VISUAL PDF IMAGE CATALOG GENERATOR ----------------

export async function runPdfCatalogJob(params: {
  target: string; // channel_id or outside locator
  style: 'photobook' | 'catalog';
  signal: AbortSignal;
  strictPhotosOnly?: boolean;
  outputDir?: string;
}): Promise<string> {
  const { target, style, signal } = params;
  const strictPhotosOnly = Boolean(params.strictPhotosOnly);
  ensureWorkspaceDirs();
  const targetOutDir = params.outputDir ? path.resolve(params.outputDir) : PDF_DIR;
  fs.mkdirSync(targetOutDir, { recursive: true });
  const pool = new Map<string, TelegramClient>();

  try {
    jobManager.update({ phase: 'Scanning Images', action: 'Resolving channel for PDF catalog...' }, true);
    const resolved = await findWorkingAccountForChannel(target, { requireCanPost: false, pool, persist: false });
    const chanId = Number(resolved.channel.channel_id);

    const imageMsgs: Api.Message[] = [];
    const albumCaptions = new Map<string, string>();
    let scanOffset = 0;
    let scanRetries = 0;

    while (!signal.aborted) {
      try {
        const prevOffset = scanOffset;
        const batch = await resolved.client.getMessages(resolved.peer, {
          offsetId: scanOffset,
          reverse: true,
          limit: 100,
        });
        scanRetries = 0;
        if (!batch || batch.length === 0) break;
        for (const m of batch) {
          const rawId = Number((m as { id?: number })?.id || 0);
          if (rawId > scanOffset) scanOffset = rawId;
          if (!(m instanceof Api.Message)) continue;
          if (m.groupedId && (m.message || '').trim()) {
            const gid = m.groupedId.toString();
            if (!albumCaptions.has(gid)) albumCaptions.set(gid, (m.message || '').trim());
          }
          if (isImageMessage(m, strictPhotosOnly)) {
            imageMsgs.push(m);
          }
        }
        if (scanOffset <= prevOffset) break;
        jobManager.update({
          action: `Scanned up to Msg #${scanOffset.toLocaleString()} — found ${imageMsgs.length} image(s)`,
        });
        await jobManager.sleepWithAbort(50, signal);
      } catch (err) {
        if (signal.aborted) break;
        const w = extractFloodSeconds(err);
        if (w) {
          await jobManager.sleepWithAbort((w + 2) * 1000, signal, `PDF scan pacing (${w}s)`);
          continue;
        }
        scanRetries++;
        const detail = err instanceof Error ? err.message : String(err);
        if (scanRetries >= 3) {
          throw new Error(
            `Channel history scan for "${resolved.channel.title}" failed at message #${scanOffset}: ${detail}`
          );
        }
        await jobManager.sleepWithAbort(2000 * scanRetries, signal, `PDF scan retry ${scanRetries}/3`);
      }
    }

    if (signal.aborted) {
      return 'PDF catalog generation stopped safely.';
    }

    if (imageMsgs.length === 0) {
      return `No images were found in "${resolved.channel.title}".`;
    }

    const cleanTitle =
      resolved.channel.title
        .replace(/[^\p{L}\p{N}\s_-]/gu, '_')
        .replace(/\s+/g, '_')
        .replace(/^_+|_+$/g, '') || 'Channel';
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const suffix = style === 'photobook' ? 'PhotoBook' : 'Catalog';
    const pdfFilename = `${cleanTitle}_${suffix}_${stamp}.pdf`;
    const pdfPath = path.join(targetOutDir, pdfFilename);
    const tempPdfPath = `${pdfPath}.tmp`;

    jobManager.update({
      phase: 'Building PDF Catalog',
      overall_done: 0,
      overall_total: imageMsgs.length,
      action: `Rendering ${imageMsgs.length} image(s) into ${pdfFilename}...`,
    }, true);

    const margin = style === 'photobook' ? 20 : 36;
    // Load pdfkit's self-contained standalone bundle lazily so compiled Bun binaries
    // have all unicode tries and standard AFM fonts embedded without external disk reads.
    const pdfMod = (await import(
      // @ts-expect-error pdfkit.standalone.js ships without a matching .d.ts declaration
      '../node_modules/pdfkit/js/pdfkit.standalone.js'
    )) as unknown as typeof PDFKit | { default: typeof PDFKit };
    const PDFDocumentCtor = typeof pdfMod === 'function' ? pdfMod : pdfMod.default;
    const doc = new PDFDocumentCtor({ size: 'A4', margin, autoFirstPage: false });
    const unicodeFont = findUnicodeFontPath();
    const regularFont = unicodeFont ? 'StudioUnicode' : 'Helvetica';
    const boldFont = unicodeFont ? 'StudioUnicode' : 'Helvetica-Bold';
    if (unicodeFont) {
      try {
        doc.registerFont('StudioUnicode', unicodeFont);
      } catch {
        // fallback to Helvetica
      }
    }

    const stream = fs.createWriteStream(tempPdfPath);
    doc.pipe(stream);

    let included = 0;
    let finalized = false;

    try {
      for (let i = 0; i < imageMsgs.length; i++) {
        if (signal.aborted) break;
        const msg = imageMsgs[i];
        jobManager.update({
          overall_done: i + 1,
          action: `Downloading & embedding image ${i + 1}/${imageMsgs.length} (Msg #${msg.id})`,
        });

        let buf: Buffer | null = null;
        for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
          try {
            const downloaded = await resolved.client.downloadMedia(msg, {});
            if (downloaded instanceof Buffer && downloaded.length > 0) {
              buf = downloaded;
            }
            break;
          } catch (err) {
            if (signal.aborted) break;
            const w = extractFloodSeconds(err);
            if (w) await jobManager.sleepWithAbort((w + 2) * 1000, signal, `PDF download wait (${w}s)`);
            else break;
          }
        }

        if (!buf || signal.aborted) continue;
        const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        if (!isJpeg && !isPng) continue;

        try {
          (doc as unknown as { openImage: (src: Buffer) => unknown }).openImage(buf);
        } catch {
          continue;
        }

        doc.addPage();
        const pageW = doc.page.width - margin * 2;
        const pageH = doc.page.height - margin * 2;

        if (style === 'catalog' && included === 0) {
          doc
            .font(boldFont)
            .fontSize(15)
            .fillColor('#0F172A')
            .text(`${resolved.channel.title} — Image Catalog`, { align: 'center' });
          doc.moveDown(0.75);
        }

        const topY = doc.y;
        const availH = style === 'catalog' ? Math.max(240, pageH - (topY - margin) - 140) : pageH;

        doc.image(buf, margin, topY, {
          fit: [pageW, availH],
          align: 'center',
          valign: 'center',
        });

        if (style === 'catalog') {
          const postLink = getPostDirectLink(resolved.entity, chanId, msg.id);
          let caption = (msg.message || '').trim();
          if (!caption && msg.groupedId) {
            caption = albumCaptions.get(msg.groupedId.toString()) || '';
          }
          if (caption.length > 320) caption = `${sliceUtf16Safe(caption, 317)}...`;

          doc.y = topY + availH + 14;
          if (caption) {
            doc.font(regularFont).fontSize(10).fillColor('#334155').text(caption, { align: 'left' });
            doc.moveDown(0.5);
          }
          doc
            .font(boldFont)
            .fontSize(10)
            .fillColor('#0284C7')
            .text(`Open Post #${msg.id} in Telegram`, { link: postLink, underline: true, align: 'center' });
        }
        included++;
      }

      if (signal.aborted) {
        doc.end();
        await new Promise<void>((resolve) => {
          stream.on('finish', resolve);
          stream.on('close', resolve);
          stream.on('error', () => resolve());
        });
        if (fs.existsSync(tempPdfPath)) fs.rmSync(tempPdfPath, { force: true });
        return 'PDF catalog generation stopped safely (partial file discarded).';
      }

      if (included === 0) {
        doc.addPage();
        doc.font(regularFont).fontSize(12).text('No JPEG/PNG images could be embedded from this channel.');
      }

      doc.end();
      await new Promise<void>((resolve, reject) => {
        stream.on('finish', resolve);
        stream.on('error', reject);
      });
      fs.renameSync(tempPdfPath, pdfPath);
      finalized = true;

      return `PDF ready: ${pdfFilename} (${included}/${imageMsgs.length} images embedded).`;
    } finally {
      if (!finalized) {
        try {
          doc.end();
        } catch {
          // ignore
        }
        try {
          stream.destroy();
        } catch {
          // ignore
        }
        if (fs.existsSync(tempPdfPath)) {
          fs.rmSync(tempPdfPath, { force: true });
        }
      }
    }
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}

// ---------------- OPTION 17: AUTO-CREATE BACKUP CHANNELS (MULTIPLIER) ----------------

export async function runChannelMultiplierJob(params: {
  sourceTarget: string;
  count: number;
  includeList: boolean;
  signal: AbortSignal;
}): Promise<string> {
  const { sourceTarget, includeList, signal } = params;
  const count = Math.min(20, Math.max(1, Math.floor(params.count)));
  const pool = new Map<string, TelegramClient>();
  let sourcePhotoPath: string | null = null;

  try {
    jobManager.update({
      phase: 'Provisioning Backup Channels',
      overall_done: 0,
      overall_total: count * (includeList ? 2 : 1),
      action: 'Resolving source channel...',
    }, true);

    const resolved = await findWorkingAccountForChannel(sourceTarget, { requireCanPost: false, pool, persist: true });
    let cleanBase = resolved.channel.title.trim();
    if (cleanBase.toLowerCase().endsWith(' source')) {
      cleanBase = cleanBase.slice(0, -7).trim();
    }

    const sourceId = Number(resolved.channel.channel_id);
    let step = 0;
    const createdTitles: string[] = [];

    // Download source channel profile photo once (if present) so new backups inherit it
    try {
      const photoBuf = await resolved.client.downloadProfilePhoto(resolved.entity, { isBig: true });
      if (photoBuf instanceof Buffer && photoBuf.length > 0) {
        sourcePhotoPath = path.join(TEMP_FOLDER, `source_avatar_${Date.now()}.jpg`);
        fs.writeFileSync(sourcePhotoPath, photoBuf);
      }
    } catch {
      sourcePhotoPath = null;
    }

    const applyChannelPhoto = async (entity: Api.Channel) => {
      if (!sourcePhotoPath || !fs.existsSync(sourcePhotoPath)) return;
      try {
        const stat = fs.statSync(sourcePhotoPath);
        const customFile = new CustomFile(path.basename(sourcePhotoPath), stat.size, sourcePhotoPath);
        const uploaded = await resolved.client.uploadFile({
          file: customFile,
          workers: 1,
        });
        await resolved.client.invoke(
          new Api.channels.EditPhoto({
            channel: entity,
            photo: new Api.InputChatUploadedPhoto({ file: uploaded }),
          })
        );
      } catch (photoErr) {
        jobManager.log(
          'warn',
          `Could not copy profile photo to "${entity.title}": ${
            photoErr instanceof Error ? photoErr.message : String(photoErr)
          }`
        );
      }
    };

    const ensureDestChannel = async (
      title: string,
      about: string,
      parentId: number,
      relation: 'backup' | 'image_list'
    ): Promise<{ entity: Api.Channel; rights: ReturnType<typeof inspectRightsFromEntity> }> => {
      const linked =
        relation === 'backup'
          ? db.getKnownBackupDestinations(parentId)
          : db.getKnownListChannels(parentId);
      const choice = chooseLinkedChannel(linked, title, false);
      if (choice.kind === 'ambiguous') {
        throw new Error(
          `Multiple explicitly linked ${relation === 'backup' ? 'backup' : 'list'} channels match "${title}". ` +
            'Remove the duplicate link before continuing.'
        );
      }

      let entity: Api.Channel;
      if (choice.kind === 'reuse') {
        const resolvedLinked = await resolveChannelForAccount(
          resolved.client,
          resolved.account,
          choice.channel
        );
        entity = resolvedLinked.entity;
        jobManager.log('info', `Reusing explicitly linked channel "${entity.title}".`);
      } else {
        entity = await createBroadcastChannelSafe(resolved.client, title, about, signal);
        await applyChannelPhoto(entity);
        jobManager.log('success', `Created channel "${title}".`);
      }

      const rights = inspectRightsFromEntity(entity);
      if (!rights.can_read || !rights.can_post) {
        throw new Error(
          `Account ${accountDisplayName(resolved.account)} cannot read/post in "${entity.title || title}".`
        );
      }
      return { entity, rights };
    };

    for (let i = 1; i <= count; i++) {
      if (signal.aborted) break;
      const destTitle = count === 1 ? `${cleanBase} Destination` : `${cleanBase} Backup ${i}`;
      jobManager.update({ action: `Setting up "${destTitle}" (${i}/${count})...` });

      const { entity: destEntity, rights: destRights } = await ensureDestChannel(
        destTitle,
        `Official Backup for ${resolved.channel.title}`,
        sourceId,
        'backup'
      );
      const destMarkedId = markedChannelIdFromEntity(destEntity);
      if (destMarkedId === null) throw new Error(`Could not derive ID for ${destTitle}`);
      const actualDestTitle = destEntity.title || destTitle;

      db.addChannel(destMarkedId, actualDestTitle, 'destination', destEntity.username || null);
      db.saveChannelAccess({
        account_phone: resolved.account.phone,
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
      db.linkChannels(sourceId, destMarkedId, 'backup');

      if (destRights.is_admin || destRights.is_owner) {
        await promoteOtherAccountsToCoAdmin(
          resolved.client,
          resolved.account.phone,
          destEntity,
          destMarkedId,
          actualDestTitle,
          pool,
          signal
        );
      } else {
        jobManager.log('warn', `Skipping Co-Admin promotion in "${actualDestTitle}": account is not an admin.`);
      }
      createdTitles.push(actualDestTitle);
      step++;
      jobManager.update({ overall_done: step });

      if (includeList && !signal.aborted) {
        const listTitle = `${destTitle} list`;
        jobManager.update({ action: `Setting up matching list channel "${listTitle}"...` });
        await jobManager.sleepWithAbort(2000, signal);

        const { entity: listEntity, rights: listRights } = await ensureDestChannel(
          listTitle,
          `Official Image Index & Directory for ${destTitle}`,
          destMarkedId,
          'image_list'
        );
        const listMarkedId = markedChannelIdFromEntity(listEntity);
        if (listMarkedId !== null) {
          const actualListTitle = listEntity.title || listTitle;
          db.addChannel(listMarkedId, actualListTitle, 'destination', listEntity.username || null);
          db.saveChannelAccess({
            account_phone: resolved.account.phone,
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
          if (listRights.is_admin || listRights.is_owner) {
            await promoteOtherAccountsToCoAdmin(
              resolved.client,
              resolved.account.phone,
              listEntity,
              listMarkedId,
              actualListTitle,
              pool,
              signal
            );
          } else {
            jobManager.log(
              'warn',
              `Skipping Co-Admin promotion in "${actualListTitle}": account is not an admin.`
            );
          }
          createdTitles.push(actualListTitle);
        }
        step++;
        jobManager.update({ overall_done: step });
      }

      if (i < count && !signal.aborted) {
        await jobManager.sleepWithAbort(3500, signal);
      }
    }

    return `Configured ${createdTitles.length} backup channel(s) and linked all connected accounts as Co-Admin.`;
  } finally {
    if (sourcePhotoPath && fs.existsSync(sourcePhotoPath)) {
      fs.rmSync(sourcePhotoPath, { force: true });
    }
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}

// ---------------- OPTION 9: PIN IMAGES IN A CHANNEL ----------------

export async function runPinImagesJob(params: {
  channelId: number;
  limit: number;
  silent: boolean;
  signal: AbortSignal;
}): Promise<string> {
  const { channelId, limit, silent, signal } = params;
  const maxPins = Math.min(200, Math.max(1, Math.floor(limit || 20)));
  const pool = new Map<string, TelegramClient>();

  try {
    jobManager.update({
      phase: 'Pinning Images',
      overall_done: 0,
      overall_total: maxPins,
      action: 'Connecting to channel with pin permissions...',
    }, true);

    const resolved = await findWorkingAccountForChannel(channelId, { requireCanPin: true, pool });
    let pinned = 0;
    let candidatesFound = 0;
    let pinFailures = 0;
    let lastPinError = '';

    for await (const msg of resolved.client.iterMessages(resolved.peer, { limit: maxPins * 4 })) {
      if (signal.aborted || pinned >= maxPins) break;
      if (!(msg instanceof Api.Message) || !isImageMessage(msg, false)) continue;
      if (msg.pinned) continue;
      candidatesFound++;

      let msgPinned = false;
      for (let attempt = 0; attempt < 3 && !signal.aborted && !msgPinned; attempt++) {
        try {
          await resolved.client.invoke(
            new Api.messages.UpdatePinnedMessage({
              peer: resolved.peer,
              id: msg.id,
              silent,
            })
          );
          msgPinned = true;
          pinned++;
          jobManager.update({
            overall_done: pinned,
            action: `Pinned image post #${msg.id} (${pinned}/${maxPins})`,
          });
          await jobManager.sleepWithAbort(1200, signal);
        } catch (err) {
          if (signal.aborted) break;
          const w = extractFloodSeconds(err);
          if (w) {
            await jobManager.sleepWithAbort((w + 2) * 1000, signal, `Pin pacing (${w}s)`);
            continue;
          }
          pinFailures++;
          lastPinError = err instanceof Error ? err.message : String(err);
          jobManager.log('warn', `Could not pin Msg #${msg.id}: ${lastPinError}`);
          break;
        }
      }
    }

    if (candidatesFound > 0 && pinned === 0 && pinFailures > 0) {
      throw new Error(`Could not pin any images in "${resolved.channel.title}": ${lastPinError}`);
    }

    return `Pinned ${pinned} image post(s) in "${resolved.channel.title}".`;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}
