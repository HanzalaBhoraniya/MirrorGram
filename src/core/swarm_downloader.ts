import fs from 'fs';
import path from 'path';
import { Api, TelegramClient, helpers } from 'telegram';
import type { AccountRecord, RawChannelRecord } from '../../server/db.ts';
import {
  accountDisplayName,
  createTelegramClient,
  ensureConnected,
  extractFloodSeconds,
  resolveChannelForAccount,
} from '../../server/telegramClient.ts';

/** Telegram MTProto maximum aligned `upload.GetFile` chunk size (1 MiB, 4096-byte aligned). */
export const CHUNK_SIZE_BYTES = 1024 * 1024;
export const MTPROTO_OFFSET_ALIGNMENT = 4096;
export const DEFAULT_DOWNLOAD_THREADS = 4;
export const MIN_DOWNLOAD_THREADS = 1;
export const MAX_DOWNLOAD_THREADS = 8;

export interface SwarmAccountSource {
  id: string;
  label: string;
  /**
   * Pulls a chunk of up to `limit` bytes starting at `offset` (4096-byte aligned).
   * Throws an error with `seconds` or `FLOOD_WAIT_<N>` on FloodWait.
   */
  fetchChunk: (offset: number, limit: number, signal: AbortSignal) => Promise<Buffer>;
  /**
   * Independently refreshes this account's own MTProto `file_reference`
   * via `messages.getMessages` when Telegram returns `FILE_REFERENCE_EXPIRED`.
   */
  refreshFileReference?: (signal: AbortSignal) => Promise<void>;
}

export interface SwarmProgressEvent {
  doneBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  activeWorkers: number;
  activeAccounts: number;
  totalAccounts: number;
  completedBlocks: number;
  totalBlocks: number;
  floodReassignments: number;
}

export interface SwarmDownloadOptions {
  totalBytes: number;
  destPath: string;
  sources: SwarmAccountSource[];
  threads?: number;
  chunkSize?: number;
  signal?: AbortSignal;
  /** Cooldown padding in seconds added on top of FloodWait (default: 2s; tests may set 0). */
  floodPadSeconds?: number;
  /** Optional custom cooldown duration override in ms (primarily for fast unit tests). */
  floodCooldownMsOverride?: (waitSec: number) => number;
  onProgress?: (event: SwarmProgressEvent) => void;
  onWarning?: (message: string) => void;
}

export interface SwarmDownloadResult {
  destPath: string;
  totalBytes: number;
  resumedBytes: number;
  downloadedBytes: number;
  totalBlocks: number;
  resumedBlocks: number;
  floodReassignments: number;
  accountBlockCounts: Record<string, number>;
  activeAccountsUsed: string[];
  elapsedMs: number;
}

interface PartSidecarMeta {
  totalBytes: number;
  chunkSize: number;
  completedBlocks: number[];
}

export interface TelegramMediaLocation {
  location: Api.TypeInputFileLocation;
  dcId: number;
  totalBytes: number;
}

function isFileReferenceError(err: unknown): boolean {
  const msg = String((err as { errorMessage?: string; message?: string })?.errorMessage || (err as Error)?.message || err || '');
  return /FILE_REFERENCE_(?:EXPIRED|INVALID)/i.test(msg);
}

function extractMigrateDc(err: unknown): number | null {
  const e = err as { newDc?: number; errorMessage?: string; message?: string };
  if (typeof e?.newDc === 'number' && Number.isInteger(e.newDc) && e.newDc > 0) {
    return e.newDc;
  }
  const msg = String(e?.errorMessage || e?.message || err || '');
  const match = msg.match(/FILE_MIGRATE_(\d+)/i);
  return match ? Number(match[1]) : null;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Download aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Download aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function pickLargestPhotoSizeType(photo: Api.Photo): { thumbSize: string; sizeBytes: number } {
  let bestType = '';
  let bestSize = 0;

  for (const s of photo.sizes || []) {
    const anySize = s as { type?: string; size?: number; sizes?: number[]; bytes?: Buffer };
    if (!anySize.type) continue;
    if (typeof anySize.size === 'number' && anySize.size >= bestSize) {
      bestSize = anySize.size;
      bestType = anySize.type;
    } else if (Array.isArray(anySize.sizes) && anySize.sizes.length > 0) {
      const top = Number(anySize.sizes[anySize.sizes.length - 1] || 0);
      if (top >= bestSize) {
        bestSize = top;
        bestType = anySize.type;
      }
    } else if (!bestType && anySize.type !== 'i') {
      bestType = anySize.type;
    }
  }

  return { thumbSize: bestType || 'y', sizeBytes: bestSize };
}

/**
 * Extracts an account-bound `InputDocumentFileLocation` or `InputPhotoFileLocation`
 * from an `Api.Message` fetched by that specific Telegram account.
 */
export function extractLocationFromMessage(msg: Api.Message): TelegramMediaLocation | null {
  if (msg.document instanceof Api.Document) {
    const doc = msg.document;
    return {
      location: new Api.InputDocumentFileLocation({
        id: doc.id,
        accessHash: doc.accessHash,
        fileReference: doc.fileReference,
        thumbSize: '',
      }),
      dcId: doc.dcId,
      totalBytes: Number(doc.size?.toString() || 0),
    };
  }

  if (msg.photo instanceof Api.Photo) {
    const photo = msg.photo;
    const { thumbSize, sizeBytes } = pickLargestPhotoSizeType(photo);
    return {
      location: new Api.InputPhotoFileLocation({
        id: photo.id,
        accessHash: photo.accessHash,
        fileReference: photo.fileReference,
        thumbSize,
      }),
      dcId: photo.dcId,
      totalBytes: sizeBytes,
    };
  }

  return null;
}

/**
 * Creates independent MTProto download sources across 1..N accounts for a single Telegram message.
 *
 * CRITICAL MTProto RULE:
 * Every participating account independently calls `messages.getMessages` for `msgId`
 * to obtain its OWN account-bound `file_reference` token before pulling chunks,
 * preventing `FILE_REFERENCE_INVALID` errors across accounts.
 */
export async function createTelegramSwarmSources(params: {
  accounts: AccountRecord[];
  channel: RawChannelRecord;
  msgId: number;
  pool: Map<string, TelegramClient>;
  onWarning?: (msg: string) => void;
}): Promise<{ sources: SwarmAccountSource[]; totalBytes: number }> {
  const { accounts, channel, msgId, pool, onWarning } = params;
  const sources: SwarmAccountSource[] = [];
  let discoveredTotalBytes = 0;

  for (const acc of accounts) {
    try {
      let client = pool.get(acc.phone);
      if (!client) {
        client = createTelegramClient(acc);
        pool.set(acc.phone, client);
      }
      await ensureConnected(client);

      const { peer } = await resolveChannelForAccount(client, acc, channel);

      // Account independently fetches the message to get its own bound file_reference
      const fetchOwnLocation = async (): Promise<TelegramMediaLocation> => {
        const fetched = await client!.getMessages(peer, { ids: [msgId] });
        const ownMsg = fetched[0];
        if (!(ownMsg instanceof Api.Message)) {
          throw new Error(`Message #${msgId} not found for ${accountDisplayName(acc)}.`);
        }
        const loc = extractLocationFromMessage(ownMsg);
        if (!loc) {
          throw new Error(`Message #${msgId} does not contain downloadable media.`);
        }
        return loc;
      };

      let currentLoc = await fetchOwnLocation();
      if (currentLoc.totalBytes > discoveredTotalBytes) {
        discoveredTotalBytes = currentLoc.totalBytes;
      }

      const label = accountDisplayName(acc);
      sources.push({
        id: acc.phone,
        label,
        refreshFileReference: async () => {
          await ensureConnected(client!);
          currentLoc = await fetchOwnLocation();
        },
        fetchChunk: async (offset: number, limit: number) => {
          await ensureConnected(client!);
          if (offset % MTPROTO_OFFSET_ALIGNMENT !== 0 || limit % MTPROTO_OFFSET_ALIGNMENT !== 0) {
            throw new Error(`Unaligned MTProto chunk request: offset=${offset}, limit=${limit}`);
          }

          let activeDc = currentLoc.dcId;
          for (let migrateAttempt = 0; migrateAttempt < 3; migrateAttempt++) {
            const sender = await client!.getSender(activeDc);
            try {
              const res = await client!.invokeWithSender(
                new Api.upload.GetFile({
                  location: currentLoc.location,
                  offset: helpers.returnBigInt(offset),
                  limit,
                  precise: true,
                  cdnSupported: false,
                }),
                sender
              );

              if (res instanceof Api.upload.File) {
                return Buffer.isBuffer(res.bytes) ? res.bytes : Buffer.from(res.bytes);
              }
              throw new Error('Unexpected CDN redirect response from Telegram upload.getFile.');
            } catch (err) {
              const newDc = extractMigrateDc(err);
              if (newDc && newDc !== activeDc) {
                activeDc = newDc;
                currentLoc = { ...currentLoc, dcId: newDc };
                continue;
              }
              throw err;
            }
          }
          throw new Error(`Too many DC migrations for ${label} at offset ${offset}.`);
        },
      });
    } catch (err) {
      onWarning?.(
        `Skipping account ${accountDisplayName(acc)} for msg #${msgId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  if (sources.length === 0) {
    throw new Error(`No participating Telegram account could access message #${msgId} in "${channel.title}".`);
  }

  return { sources, totalBytes: discoveredTotalBytes };
}

function readPartMeta(metaPath: string, totalBytes: number, chunkSize: number): Set<number> {
  try {
    if (!fs.existsSync(metaPath)) return new Set();
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<PartSidecarMeta>;
    if (parsed.totalBytes !== totalBytes || parsed.chunkSize !== chunkSize || !Array.isArray(parsed.completedBlocks)) {
      return new Set();
    }
    const maxBlock = Math.ceil(totalBytes / chunkSize);
    return new Set(
      parsed.completedBlocks.filter(
        (b): b is number => Number.isInteger(b) && b >= 0 && b < maxBlock
      )
    );
  } catch {
    return new Set();
  }
}

function writePartMeta(metaPath: string, totalBytes: number, chunkSize: number, completed: Set<number>): void {
  try {
    const payload: PartSidecarMeta = {
      totalBytes,
      chunkSize,
      completedBlocks: [...completed].sort((a, b) => a - b),
    };
    fs.writeFileSync(metaPath, JSON.stringify(payload), 'utf8');
  } catch {
    // Non-fatal metadata write error
  }
}

/**
 * High-speed parallel & multi-account striped swarm downloader.
 *
 * - Splits files into aligned `1 MiB` (`1,048,576`-byte) blocks.
 * - Pre-allocates `<destPath>.part` on disk and writes each block directly at its
 *   exact byte offset (`pwrite`), keeping RAM usage flat even on 2 GB+ files.
 * - Stripes block indices round-robin across participating accounts (`0, N, 2N...`
 *   for Account 0; `1, N+1, 2N+1...` for Account 1).
 * - Automatically places FloodWait-limited accounts into cooldown and reassigns
 *   their remaining blocks to active standby accounts.
 * - Persists completed block indices so interrupted `.part` downloads resume cleanly,
 *   then atomically renames `<destPath>.part` to `<destPath>` upon completion.
 */
export async function downloadFileSwarm(options: SwarmDownloadOptions): Promise<SwarmDownloadResult> {
  const {
    totalBytes,
    destPath,
    sources,
    signal,
    onProgress,
    onWarning,
  } = options;

  if (!sources || sources.length === 0) {
    throw new Error('At least one download account source is required.');
  }
  if (!Number.isFinite(totalBytes) || totalBytes < 0) {
    throw new Error(`Invalid totalBytes: ${totalBytes}`);
  }

  const chunkSize = options.chunkSize ?? CHUNK_SIZE_BYTES;
  if (chunkSize <= 0 || chunkSize % MTPROTO_OFFSET_ALIGNMENT !== 0 || chunkSize > CHUNK_SIZE_BYTES) {
    throw new Error(
      `Invalid chunkSize ${chunkSize}. Must be a 4096-byte aligned multiple up to ${CHUNK_SIZE_BYTES}.`
    );
  }

  const threads = Math.min(
    MAX_DOWNLOAD_THREADS,
    Math.max(MIN_DOWNLOAD_THREADS, Math.floor(options.threads ?? DEFAULT_DOWNLOAD_THREADS))
  );
  const floodPadSec = options.floodPadSeconds ?? 2;

  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const metaPath = `${destPath}.part.meta.json`;

  // Zero-byte file edge case
  if (totalBytes === 0) {
    fs.writeFileSync(partPath, Buffer.alloc(0));
    fs.renameSync(partPath, destPath);
    if (fs.existsSync(metaPath)) fs.rmSync(metaPath, { force: true });
    return {
      destPath,
      totalBytes: 0,
      resumedBytes: 0,
      downloadedBytes: 0,
      totalBlocks: 0,
      resumedBlocks: 0,
      floodReassignments: 0,
      accountBlockCounts: Object.fromEntries(sources.map((s) => [s.id, 0])),
      activeAccountsUsed: [],
      elapsedMs: Date.now() - startedAt,
    };
  }

  const totalBlocks = Math.ceil(totalBytes / chunkSize);
  let completedBlocks = new Set<number>();

  // Check if a compatible .part file exists to resume cleanly
  const partExists = fs.existsSync(partPath) && fs.statSync(partPath).size === totalBytes;
  if (partExists) {
    completedBlocks = readPartMeta(metaPath, totalBytes, chunkSize);
  }

  let fh: fs.promises.FileHandle;
  if (partExists && completedBlocks.size > 0) {
    fh = await fs.promises.open(partPath, 'r+');
  } else {
    completedBlocks.clear();
    fh = await fs.promises.open(partPath, 'w+');
    await fh.truncate(totalBytes);
  }

  const blockByteLength = (blockIdx: number): number => {
    const offset = blockIdx * chunkSize;
    return Math.min(chunkSize, totalBytes - offset);
  };

  let resumedBytes = 0;
  for (const b of completedBlocks) {
    resumedBytes += blockByteLength(b);
  }
  const resumedBlocks = completedBlocks.size;

  // Build round-robin striped queues per participating account
  interface AccountState {
    index: number;
    source: SwarmAccountSource;
    queue: number[];
    cooldownUntil: number;
    fatalError: string | null;
    completedCount: number;
    activeWorkers: number;
  }

  const accountStates: AccountState[] = sources.map((source, index) => ({
    index,
    source,
    queue: [],
    cooldownUntil: 0,
    fatalError: null,
    completedCount: 0,
    activeWorkers: 0,
  }));

  for (let b = 0; b < totalBlocks; b++) {
    if (completedBlocks.has(b)) continue;
    const ownerIdx = b % accountStates.length;
    accountStates[ownerIdx].queue.push(b);
  }

  const failoverQueue: number[] = [];
  const blockRetries = new Map<number, number>();
  const MAX_RETRIES_PER_BLOCK = 6;

  let doneBytes = resumedBytes;
  let downloadedBytes = 0;
  let floodReassignments = 0;
  let activeWorkers = 0;
  let lastMetaSaveCount = completedBlocks.size;
  let lastProgressEmit = 0;
  let fatalSwarmError: Error | null = null;

  const hasRemainingWork = (): boolean => {
    if (failoverQueue.length > 0) return true;
    return accountStates.some((st) => st.queue.length > 0);
  };

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressEmit < 120) return;
    lastProgressEmit = now;

    const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
    const speedBytesPerSec = downloadedBytes / elapsedSec;
    const remainingBytes = Math.max(0, totalBytes - doneBytes);
    const etaSeconds =
      remainingBytes === 0
        ? 0
        : speedBytesPerSec > 0
          ? remainingBytes / speedBytesPerSec
          : null;
    const activeAccounts = accountStates.filter(
      (st) => !st.fatalError && st.cooldownUntil <= now
    ).length;

    onProgress({
      doneBytes,
      totalBytes,
      percent: totalBytes > 0 ? Math.min(100, (doneBytes / totalBytes) * 100) : 100,
      speedBytesPerSec,
      etaSeconds,
      activeWorkers,
      activeAccounts,
      totalAccounts: accountStates.length,
      completedBlocks: completedBlocks.size,
      totalBlocks,
      floodReassignments,
    });
  };

  /**
   * Assigns the next available (account, blockIndex) pair for a worker.
   * Prefers each account's own round-robin striped blocks, then failover blocks,
   * then work-stealing from cooled-down or overloaded peers.
   */
  const claimWorkForAccount = (preferredAccountIdx: number): { account: AccountState; blockIdx: number } | null => {
    const now = Date.now();
    const usable = accountStates.filter((st) => !st.fatalError && st.cooldownUntil <= now);
    if (usable.length === 0) return null;

    // Order candidates starting from worker's home account, then least-busy active accounts
    const ordered = [...usable].sort((a, b) => {
      const aHome = a.index === preferredAccountIdx ? 0 : 1;
      const bHome = b.index === preferredAccountIdx ? 0 : 1;
      if (aHome !== bHome) return aHome - bHome;
      return a.activeWorkers - b.activeWorkers;
    });

    // 1. Prefer an account pulling from its own striped queue
    for (const acc of ordered) {
      if (acc.queue.length > 0) {
        const blockIdx = acc.queue.shift()!;
        return { account: acc, blockIdx };
      }
    }

    // 2. Pull reassigned blocks from the shared failover queue
    if (failoverQueue.length > 0) {
      const blockIdx = failoverQueue.shift()!;
      return { account: ordered[0], blockIdx };
    }

    // 3. Steal from any cooled-down or busy peer's remaining queue so we never stall
    const donor = accountStates.find((st) => st.queue.length > 0);
    if (donor) {
      const blockIdx = donor.queue.shift()!;
      return { account: ordered[0], blockIdx };
    }

    return null;
  };

  const workerCount = Math.min(threads, Math.max(1, totalBlocks - resumedBlocks));
  emitProgress(true);

  const runWorker = async (workerId: number): Promise<void> => {
    const homeAccountIdx = workerId % accountStates.length;

    while (!signal?.aborted && !fatalSwarmError) {
      const claimed = claimWorkForAccount(homeAccountIdx);
      if (!claimed) {
        if (!hasRemainingWork()) {
          return;
        }
        // Check if any non-fatal accounts exist (waiting on FloodWait cooldown)
        const alive = accountStates.filter((st) => !st.fatalError);
        if (alive.length === 0) {
          fatalSwarmError = new Error('All participating accounts failed during download.');
          return;
        }
        const earliestCooldown = Math.min(...alive.map((st) => st.cooldownUntil));
        const waitMs = Math.max(25, Math.min(5000, earliestCooldown - Date.now()));
        await sleepWithAbort(waitMs, signal);
        continue;
      }

      const { account, blockIdx } = claimed;
      const offset = blockIdx * chunkSize;
      const expectedLen = blockByteLength(blockIdx);

      activeWorkers++;
      account.activeWorkers++;

      try {
        const chunk = await account.source.fetchChunk(offset, chunkSize, signal ?? new AbortController().signal);

        if (signal?.aborted) {
          failoverQueue.unshift(blockIdx);
          return;
        }

        if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
          throw new Error(`Received empty chunk for block #${blockIdx} (offset ${offset}).`);
        }

        const writeLen = Math.min(expectedLen, chunk.length);
        // Direct pwrite at exact byte offset (safe under concurrent workers)
        let writtenTotal = 0;
        while (writtenTotal < writeLen) {
          const { bytesWritten } = await fh.write(
            chunk,
            writtenTotal,
            writeLen - writtenTotal,
            offset + writtenTotal
          );
          if (bytesWritten <= 0) {
            throw new Error(`Short write on .part file at offset ${offset + writtenTotal}.`);
          }
          writtenTotal += bytesWritten;
        }

        completedBlocks.add(blockIdx);
        account.completedCount++;
        doneBytes += writeLen;
        downloadedBytes += writeLen;

        if (completedBlocks.size - lastMetaSaveCount >= 4 || completedBlocks.size === totalBlocks) {
          writePartMeta(metaPath, totalBytes, chunkSize, completedBlocks);
          lastMetaSaveCount = completedBlocks.size;
        }

        emitProgress(false);
      } catch (err) {
        if (signal?.aborted) {
          failoverQueue.unshift(blockIdx);
          return;
        }

        const floodSec = extractFloodSeconds(err);
        if (floodSec !== null) {
          const cooldownMs = options.floodCooldownMsOverride
            ? options.floodCooldownMsOverride(floodSec)
            : (floodSec + floodPadSec) * 1000;
          account.cooldownUntil = Date.now() + Math.max(10, cooldownMs);

          // Reassign this block + all remaining queued blocks from the flooded account
          const reassignedBlocks = [blockIdx, ...account.queue.splice(0)];
          failoverQueue.push(...reassignedBlocks);
          floodReassignments += reassignedBlocks.length;

          onWarning?.(
            `FloodWait ${floodSec}s on ${account.source.label} — cooling down and reassigning ${reassignedBlocks.length} block(s) to active accounts.`
          );
          continue;
        }

        if (isFileReferenceError(err) && account.source.refreshFileReference) {
          try {
            await account.source.refreshFileReference(signal ?? new AbortController().signal);
            account.queue.unshift(blockIdx);
            continue;
          } catch (refreshErr) {
            account.fatalError = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
            failoverQueue.push(blockIdx, ...account.queue.splice(0));
            onWarning?.(`Failed to refresh file_reference on ${account.source.label}: ${account.fatalError}`);
            continue;
          }
        }

        const attempts = (blockRetries.get(blockIdx) || 0) + 1;
        blockRetries.set(blockIdx, attempts);
        if (attempts >= MAX_RETRIES_PER_BLOCK) {
          fatalSwarmError = new Error(
            `Block #${blockIdx} (offset ${offset}) failed after ${attempts} attempts: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          return;
        }

        failoverQueue.push(blockIdx);
        await sleepWithAbort(Math.min(2000, 250 * attempts), signal);
      } finally {
        activeWorkers--;
        account.activeWorkers--;
      }
    }
  };

  let finalized = false;
  try {
    if (completedBlocks.size < totalBlocks) {
      await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));
    }

    if (fatalSwarmError) {
      throw fatalSwarmError;
    }

    if (signal?.aborted) {
      writePartMeta(metaPath, totalBytes, chunkSize, completedBlocks);
      throw new Error('Download aborted');
    }

    if (completedBlocks.size < totalBlocks) {
      writePartMeta(metaPath, totalBytes, chunkSize, completedBlocks);
      throw new Error(`Incomplete download: ${completedBlocks.size}/${totalBlocks} blocks finished.`);
    }

    await fh.sync();
    await fh.close();
    fs.renameSync(partPath, destPath);
    if (fs.existsSync(metaPath)) {
      fs.rmSync(metaPath, { force: true });
    }
    finalized = true;
    emitProgress(true);

    return {
      destPath,
      totalBytes,
      resumedBytes,
      downloadedBytes,
      totalBlocks,
      resumedBlocks,
      floodReassignments,
      accountBlockCounts: Object.fromEntries(
        accountStates.map((st) => [st.source.id, st.completedCount])
      ),
      activeAccountsUsed: accountStates
        .filter((st) => st.completedCount > 0)
        .map((st) => st.source.label),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (!finalized) {
      writePartMeta(metaPath, totalBytes, chunkSize, completedBlocks);
      await fh.close().catch(() => {});
    }
  }
}
