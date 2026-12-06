import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { Api, TelegramClient } from 'telegram';
import type { PdfCatalogFile } from '../src/types.ts';
import {
  type AccountRecord,
  type RawChannelRecord,
  db,
  rawChannelIdFromMarked,
} from './db.ts';
import { jobManager } from './jobManager.ts';
import { PDF_DIR, TEMP_FOLDER, cleanupTempDir, ensureWorkspaceDirs } from './paths.ts';
import {
  accountDisplayName,
  createTelegramClient,
  ensureConnected,
  extractFloodSeconds,
  findWorkingAccountForChannel,
  inspectRightsFromEntity,
  markedChannelIdFromEntity,
  resolveChannelForAccount,
} from './telegramClient.ts';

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
      return { filename, size_bytes: st.size, created_at: st.mtimeMs };
    })
    .sort((a, b) => b.created_at - a.created_at);
}

// ---------------- OPTION 14: POPULATE & CREATE IMAGE LIST CHANNEL ----------------

export async function populateListChannelFromDestination(params: {
  destChan: RawChannelRecord;
  targetChan: RawChannelRecord;
  strictPhotosOnly: boolean;
  resetProgress?: boolean;
  signal: AbortSignal;
}): Promise<number> {
  const { destChan, targetChan, strictPhotosOnly, resetProgress, signal } = params;
  const dstId = Number(destChan.channel_id);
  const targetId = Number(targetChan.channel_id);

  if (resetProgress) {
    db.clearProgress(dstId, targetId);
    jobManager.log('info', `Reset list progress for "${targetChan.title}". Indexing from post #1.`);
  }

  const pool = new Map<string, TelegramClient>();
  try {
    const reader = await findWorkingAccountForChannel(destChan, { requireCanPost: false, pool });
    const { peer: targetPeer1 } = await resolveChannelForAccount(reader.client, reader.account, targetChan);

    // Find optional standby poster for FloodWait handover
    let standbyClient: TelegramClient | null = null;
    let standbyPeer: Api.InputPeerChannel | null = null;
    let standbyLabel = '';
    for (const acc of db.listAccountsRaw()) {
      if (acc.phone === reader.account.phone || acc.account_status === 'logged_out') continue;
      try {
        const c = createTelegramClient(acc);
        pool.set(acc.phone, c);
        await ensureConnected(c);
        const { peer, entity } = await resolveChannelForAccount(c, acc, targetChan);
        if (inspectRightsFromEntity(entity).can_post) {
          standbyClient = c;
          standbyPeer = peer;
          standbyLabel = accountDisplayName(acc);
          break;
        }
      } catch {
        // skip
      }
    }

    const { done: processedSet, cursor } = db.loadProgress(dstId, targetId);
    const seenAlbums = db.loadIndexedAlbums(dstId, targetId);

    let activeClient = reader.client;
    let activePeer = targetPeer1;
    let activeLabel = accountDisplayName(reader.account);
    let indexedCount = 0;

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
      if (gid) seenAlbums.add(gid);

      const postLink = getPostDirectLink(reader.entity, dstId, msg.id);
      const orig = (msg.message || '').trim();
      const newCaption = orig ? `${orig}\n\nView in Backup: ${postLink}` : `View in Backup: ${postLink}`;

      const tempFile = path.join(TEMP_FOLDER, `list_img_${msg.id}.jpg`);
      let sent = false;

      while (!sent && !signal.aborted) {
        try {
          await ensureConnected(reader.client);
          const buf = await reader.client.downloadMedia(msg, {});
          if (!buf || !(buf instanceof Buffer) || buf.length === 0) {
            db.upsertTransferRecord({
              source_id: dstId,
              dest_id: targetId,
              msg_id: msg.id,
              status: 'skipped_empty',
              detail: 'Empty image download',
            });
            processedSet.add(msg.id);
            db.setCursor(dstId, targetId, msg.id);
            break;
          }
          fs.writeFileSync(tempFile, buf);
          await ensureConnected(activeClient);
          await activeClient.sendFile(activePeer, { file: tempFile, caption: newCaption });
          sent = true;
          indexedCount++;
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
            action: `[${activeLabel}] Indexed post #${msg.id} (${indexedCount} new)`,
          });
          await jobManager.sleepWithAbort(1000 + Math.random() * 800, signal);
        } catch (err) {
          const waitSec = extractFloodSeconds(err);
          if (waitSec) {
            if (standbyClient && standbyPeer && activeClient === reader.client && waitSec >= 15) {
              jobManager.log('warn', `FloodWait ${waitSec}s — handing list indexing to ${standbyLabel}.`);
              activeClient = standbyClient;
              activePeer = standbyPeer;
              activeLabel = standbyLabel;
              continue;
            }
            await jobManager.sleepWithAbort((waitSec + 3) * 1000, signal, `List pacing (${waitSec}s)`);
            continue;
          }
          db.upsertTransferRecord({
            source_id: dstId,
            dest_id: targetId,
            msg_id: msg.id,
            status: 'skipped_empty',
            detail: err instanceof Error ? err.message : String(err),
          });
          processedSet.add(msg.id);
          db.setCursor(dstId, targetId, msg.id);
          break;
        } finally {
          if (fs.existsSync(tempFile)) fs.rmSync(tempFile, { force: true });
        }
      }
    }

    return indexedCount;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
    cleanupTempDir();
  }
}

async function createBroadcastChannelSafe(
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

async function promoteOtherAccountsToCoAdmin(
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

  const fullRights = new Api.ChatAdminRights({
    changeInfo: true,
    postMessages: true,
    editMessages: true,
    deleteMessages: true,
    banUsers: true,
    inviteUsers: true,
    pinMessages: true,
    addAdmins: true,
    manageCall: true,
  });

  for (const alt of others) {
    if (signal.aborted) break;
    try {
      let altClient = pool.get(alt.phone);
      if (!altClient) {
        altClient = createTelegramClient(alt);
        pool.set(alt.phone, altClient);
      }
      await ensureConnected(altClient);
      const meAlt = (await altClient.getMe()) as Api.User;
      const inputUser = await creatorClient.getInputEntity(meAlt.username ? `@${meAlt.username}` : meAlt.id);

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
              adminRights: fullRights,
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
        db.saveChannelAccess({
          account_phone: alt.phone,
          channel_id: markedId,
          channel_type: 'destination',
          access_hash: altPeer.accessHash.toString(),
          title,
          can_read: true,
          can_post: true,
          is_admin: true,
          is_owner: false,
          access_state: 'verified',
        });
      }
      jobManager.log('info', `Promoted ${accountDisplayName(alt)} to Co-Admin in "${title}".`);
    } catch {
      // Non-fatal co-admin promotion note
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
    const resolved = await findWorkingAccountForChannel(target, { requireCanPost: false, pool });
    const listTitle = `${resolved.channel.title} list`;

    let listEntity: Api.Channel | null = null;
    const dialogs = await resolved.client.getDialogs({ limit: 150 });
    for (const d of dialogs) {
      if (d.entity instanceof Api.Channel && (d.entity.title || '').trim().toLowerCase() === listTitle.trim().toLowerCase()) {
        listEntity = d.entity;
        jobManager.log('info', `Reusing existing catalog channel "${d.entity.title}".`);
        break;
      }
    }

    if (!listEntity) {
      jobManager.update({ action: `Creating broadcast channel "${listTitle}"...` });
      listEntity = await createBroadcastChannelSafe(
        resolved.client,
        listTitle,
        `Official Image Index & Directory for ${resolved.channel.title}`,
        signal
      );
      jobManager.log('success', `Created catalog channel "${listTitle}".`);
    }

    const listMarkedId = markedChannelIdFromEntity(listEntity);
    if (listMarkedId === null) throw new Error('Failed to determine marked channel ID.');

    db.addChannel(listMarkedId, listTitle, 'destination', listEntity.username || null);
    db.saveChannelAccess({
      account_phone: resolved.account.phone,
      channel_id: listMarkedId,
      channel_type: 'destination',
      access_hash: (listEntity.accessHash || 0).toString(),
      title: listTitle,
      can_read: true,
      can_post: true,
      is_admin: true,
      is_owner: true,
      access_state: 'verified',
    });

    await promoteOtherAccountsToCoAdmin(
      resolved.client,
      resolved.account.phone,
      listEntity,
      listMarkedId,
      listTitle,
      pool,
      signal
    );

    const targetChan = db.getChannel(listMarkedId, 'destination')!;
    const indexed = await populateListChannelFromDestination({
      destChan: resolved.channel,
      targetChan,
      strictPhotosOnly,
      resetProgress,
      signal,
    });

    return `Image List Channel "${listTitle}" updated with ${indexed} new image post(s).`;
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
}): Promise<string> {
  const { target, style, signal } = params;
  ensureWorkspaceDirs();
  const pool = new Map<string, TelegramClient>();
  const buildDir = path.join(TEMP_FOLDER, `pdf_${Date.now()}`);
  fs.mkdirSync(buildDir, { recursive: true });

  try {
    jobManager.update({ phase: 'Scanning Images', action: 'Resolving channel for PDF catalog...' }, true);
    const resolved = await findWorkingAccountForChannel(target, { requireCanPost: false, pool });
    const chanId = Number(resolved.channel.channel_id);

    const imageMsgs: Api.Message[] = [];
    const albumCaptions = new Map<string, string>();
    let scanOffset = 0;

    while (!signal.aborted) {
      try {
        const batch = await resolved.client.getMessages(resolved.peer, {
          offsetId: scanOffset,
          reverse: true,
          limit: 100,
        });
        if (!batch || batch.length === 0) break;
        for (const m of batch) {
          if (!(m instanceof Api.Message)) continue;
          scanOffset = m.id;
          if (m.groupedId && (m.message || '').trim()) {
            const gid = m.groupedId.toString();
            if (!albumCaptions.has(gid)) albumCaptions.set(gid, (m.message || '').trim());
          }
          if (isImageMessage(m, false)) {
            imageMsgs.push(m);
          }
        }
        jobManager.update({
          action: `Scanned up to Msg #${scanOffset.toLocaleString()} — found ${imageMsgs.length} image(s)`,
        });
        await jobManager.sleepWithAbort(50, signal);
      } catch (err) {
        const w = extractFloodSeconds(err);
        if (w) {
          await jobManager.sleepWithAbort((w + 2) * 1000, signal, `PDF scan pacing (${w}s)`);
          continue;
        }
        break;
      }
    }

    if (imageMsgs.length === 0) {
      return `No images were found in "${resolved.channel.title}".`;
    }

    const cleanTitle = resolved.channel.title.replace(/[^\w\s-]/g, '_').trim() || 'Channel';
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    const suffix = style === 'photobook' ? 'PhotoBook' : 'Catalog';
    const pdfFilename = `${cleanTitle}_${suffix}_${stamp}.pdf`;
    const pdfPath = path.join(PDF_DIR, pdfFilename);

    jobManager.update({
      phase: 'Building PDF Catalog',
      overall_done: 0,
      overall_total: imageMsgs.length,
      action: `Rendering ${imageMsgs.length} image(s) into ${pdfFilename}...`,
    }, true);

    const margin = style === 'photobook' ? 20 : 36;
    const doc = new PDFDocument({ size: 'A4', margin, autoFirstPage: false });
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    let included = 0;

    for (let i = 0; i < imageMsgs.length; i++) {
      if (signal.aborted) break;
      const msg = imageMsgs[i];
      jobManager.update({
        overall_done: i + 1,
        action: `Downloading & embedding image ${i + 1}/${imageMsgs.length} (Msg #${msg.id})`,
      });

      let buf: Buffer | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const downloaded = await resolved.client.downloadMedia(msg, {});
          if (downloaded instanceof Buffer && downloaded.length > 0) {
            buf = downloaded;
          }
          break;
        } catch (err) {
          const w = extractFloodSeconds(err);
          if (w) await jobManager.sleepWithAbort((w + 2) * 1000, signal, `PDF download wait (${w}s)`);
          else break;
        }
      }

      if (!buf) continue;
      // PDFKit natively embeds JPEG and PNG buffers; check magic headers to avoid crashes on WebP
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      if (!isJpeg && !isPng) continue;

      doc.addPage();
      const pageW = doc.page.width - margin * 2;
      const pageH = doc.page.height - margin * 2;

      if (style === 'catalog' && included === 0) {
        doc
          .font('Helvetica-Bold')
          .fontSize(15)
          .fillColor('#0F172A')
          .text(`${resolved.channel.title} — Image Catalog`, { align: 'center' });
        doc.moveDown(0.75);
      }

      const topY = doc.y;
      const availH = style === 'catalog' ? Math.max(240, pageH - (topY - margin) - 140) : pageH;

      try {
        doc.image(buf, margin, topY, {
          fit: [pageW, availH],
          align: 'center',
          valign: 'center',
        });
      } catch {
        continue;
      }

      if (style === 'catalog') {
        const postLink = getPostDirectLink(resolved.entity, chanId, msg.id);
        let caption = (msg.message || '').trim();
        if (!caption && msg.groupedId) {
          caption = albumCaptions.get(msg.groupedId.toString()) || '';
        }
        if (caption.length > 320) caption = `${caption.slice(0, 317)}...`;

        doc.y = topY + availH + 14;
        if (caption) {
          doc.font('Helvetica').fontSize(10).fillColor('#334155').text(caption, { align: 'left' });
          doc.moveDown(0.5);
        }
        doc
          .font('Helvetica-Bold')
          .fontSize(10)
          .fillColor('#0284C7')
          .text(`Open Post #${msg.id} in Telegram`, { link: postLink, underline: true, align: 'center' });
      }
      included++;
    }

    if (included === 0) {
      doc.addPage();
      doc.font('Helvetica').fontSize(12).text('No JPEG/PNG images could be embedded from this channel.');
    }

    doc.end();
    await new Promise<void>((resolve, reject) => {
      stream.on('finish', resolve);
      stream.on('error', reject);
    });

    return `PDF ready: ${pdfFilename} (${included}/${imageMsgs.length} images embedded).`;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
    fs.rmSync(buildDir, { recursive: true, force: true });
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

  try {
    jobManager.update({
      phase: 'Provisioning Backup Channels',
      overall_done: 0,
      overall_total: count * (includeList ? 2 : 1),
      action: 'Resolving source channel...',
    }, true);

    const resolved = await findWorkingAccountForChannel(sourceTarget, { requireCanPost: false, pool });
    let cleanBase = resolved.channel.title.trim();
    if (cleanBase.toLowerCase().endsWith(' source')) {
      cleanBase = cleanBase.slice(0, -7).trim();
    }

    const existingDests = new Map(
      db.listChannelsRaw('destination').map((c) => [c.title.trim().toLowerCase(), c])
    );
    const dialogs = await resolved.client.getDialogs({ limit: 150 });
    let step = 0;
    const createdTitles: string[] = [];

    const ensureDestChannel = async (title: string, about: string): Promise<Api.Channel> => {
      const lower = title.trim().toLowerCase();
      const existingDb = existingDests.get(lower);
      if (existingDb) {
        try {
          const { entity } = await resolveChannelForAccount(resolved.client, resolved.account, existingDb);
          jobManager.log('info', `Reusing existing channel from DB: "${title}".`);
          return entity;
        } catch {
          // fall through
        }
      }
      for (const d of dialogs) {
        if (d.entity instanceof Api.Channel && (d.entity.title || '').trim().toLowerCase() === lower) {
          jobManager.log('info', `Reusing existing channel in Telegram: "${title}".`);
          return d.entity;
        }
      }
      const created = await createBroadcastChannelSafe(resolved.client, title, about, signal);
      jobManager.log('success', `Created channel "${title}".`);
      return created;
    };

    for (let i = 1; i <= count; i++) {
      if (signal.aborted) break;
      const destTitle = count === 1 ? `${cleanBase} Destination` : `${cleanBase} Backup ${i}`;
      jobManager.update({ action: `Setting up "${destTitle}" (${i}/${count})...` });

      const destEntity = await ensureDestChannel(destTitle, `Official Backup for ${resolved.channel.title}`);
      const destMarkedId = markedChannelIdFromEntity(destEntity);
      if (destMarkedId === null) throw new Error(`Could not derive ID for ${destTitle}`);

      db.addChannel(destMarkedId, destTitle, 'destination', destEntity.username || null);
      db.saveChannelAccess({
        account_phone: resolved.account.phone,
        channel_id: destMarkedId,
        channel_type: 'destination',
        access_hash: (destEntity.accessHash || 0).toString(),
        title: destTitle,
        can_read: true,
        can_post: true,
        is_admin: true,
        is_owner: true,
        access_state: 'verified',
      });

      await promoteOtherAccountsToCoAdmin(
        resolved.client,
        resolved.account.phone,
        destEntity,
        destMarkedId,
        destTitle,
        pool,
        signal
      );
      createdTitles.push(destTitle);
      step++;
      jobManager.update({ overall_done: step });

      if (includeList && !signal.aborted) {
        const listTitle = `${destTitle} list`;
        jobManager.update({ action: `Setting up matching list channel "${listTitle}"...` });
        await jobManager.sleepWithAbort(2000, signal);

        const listEntity = await ensureDestChannel(listTitle, `Official Image Index & Directory for ${destTitle}`);
        const listMarkedId = markedChannelIdFromEntity(listEntity);
        if (listMarkedId !== null) {
          db.addChannel(listMarkedId, listTitle, 'destination', listEntity.username || null);
          db.saveChannelAccess({
            account_phone: resolved.account.phone,
            channel_id: listMarkedId,
            channel_type: 'destination',
            access_hash: (listEntity.accessHash || 0).toString(),
            title: listTitle,
            can_read: true,
            can_post: true,
            is_admin: true,
            is_owner: true,
            access_state: 'verified',
          });
          await promoteOtherAccountsToCoAdmin(
            resolved.client,
            resolved.account.phone,
            listEntity,
            listMarkedId,
            listTitle,
            pool,
            signal
          );
          createdTitles.push(listTitle);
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
      action: 'Connecting to channel with admin rights...',
    }, true);

    const resolved = await findWorkingAccountForChannel(channelId, { requireCanPost: true, pool });
    let pinned = 0;

    for await (const msg of resolved.client.iterMessages(resolved.peer, { limit: maxPins * 4 })) {
      if (signal.aborted || pinned >= maxPins) break;
      if (!(msg instanceof Api.Message) || !isImageMessage(msg, false)) continue;
      if (msg.pinned) continue;

      try {
        await resolved.client.invoke(
          new Api.messages.UpdatePinnedMessage({
            peer: resolved.peer,
            id: msg.id,
            silent,
          })
        );
        pinned++;
        jobManager.update({
          overall_done: pinned,
          action: `Pinned image post #${msg.id} (${pinned}/${maxPins})`,
        });
        await jobManager.sleepWithAbort(1200, signal);
      } catch (err) {
        const w = extractFloodSeconds(err);
        if (w) {
          await jobManager.sleepWithAbort((w + 2) * 1000, signal, `Pin pacing (${w}s)`);
        } else {
          jobManager.log('warn', `Could not pin Msg #${msg.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return `Pinned ${pinned} image post(s) in "${resolved.channel.title}".`;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}
