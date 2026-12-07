import type {
  ActiveJobState,
  DashboardSnapshot,
  RebrandRules,
  RoleDiscoveryResult,
} from '../types.ts';

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  getSnapshot: () => requestJson<DashboardSnapshot>('/api/snapshot'),

  stopJob: () => requestJson<{ ok: boolean; stopped: boolean; job: ActiveJobState }>('/api/jobs/stop', { method: 'POST' }),

  startAccountAuth: (payload: { phone: string; api_id: number; api_hash: string }) =>
    requestJson<{ ok: boolean; authId: string; phone: string }>('/api/accounts/auth/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyAccountAuth: (payload: { authId: string; phoneCode?: string; password2fa?: string }) =>
    requestJson<{ ok: boolean; needsPassword?: boolean; account?: unknown; snapshot?: DashboardSnapshot }>(
      '/api/accounts/auth/verify',
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  cancelAccountAuth: (authId: string) =>
    requestJson<{ ok: boolean }>('/api/accounts/auth/cancel', {
      method: 'POST',
      body: JSON.stringify({ authId }),
    }),

  checkAccounts: (phone?: string) =>
    requestJson<{
      ok: boolean;
      summary?: { active_count: number; logged_out_count: number; unreachable_count: number };
      snapshot: DashboardSnapshot;
    }>('/api/accounts/check', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    }),

  deleteAccount: (phone: string) =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>(`/api/accounts/${encodeURIComponent(phone)}`, {
      method: 'DELETE',
    }),

  getAccountDialogs: (phone: string) =>
    requestJson<{
      ok: boolean;
      dialogs: Array<{
        channel_id: string;
        title: string;
        username: string | null;
        access_hash: string;
        can_read: boolean;
        can_post: boolean;
        is_admin: boolean;
        is_owner: boolean;
        restricted: boolean;
        already_saved_as: Array<'source' | 'destination'>;
      }>;
    }>(`/api/accounts/${encodeURIComponent(phone)}/dialogs`),

  importChannels: (payload: {
    account_phone: string;
    items: Array<{
      channel_id: string;
      title: string;
      username: string | null;
      access_hash: string;
      channel_type: 'source' | 'destination';
      can_read: boolean;
      can_post: boolean;
      is_admin: boolean;
      is_owner: boolean;
    }>;
  }) =>
    requestJson<{ ok: boolean; imported: number; snapshot: DashboardSnapshot }>('/api/channels/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  registerChannelManual: (locator: string, channel_type: 'source' | 'destination') =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>('/api/channels/manual', {
      method: 'POST',
      body: JSON.stringify({ locator, channel_type }),
    }),

  toggleChannelType: (channel_id: string, channel_type: 'source' | 'destination') =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>('/api/channels/toggle-type', {
      method: 'POST',
      body: JSON.stringify({ channel_id, channel_type }),
    }),

  repairChannel: (channel_id: string, channel_type: 'source' | 'destination') =>
    requestJson<{ ok: boolean; verifiedAccounts: number; title: string; snapshot: DashboardSnapshot }>(
      '/api/channels/repair',
      { method: 'POST', body: JSON.stringify({ channel_id, channel_type }) }
    ),

  removeChannel: (channel_id: string, channel_type: 'source' | 'destination') =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>('/api/channels', {
      method: 'DELETE',
      body: JSON.stringify({ channel_id, channel_type }),
    }),

  refreshPermissions: () =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/permissions/refresh', { method: 'POST' }),

  pinImages: (payload: { channel_id: string; limit: number; silent: boolean }) =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/channels/pin-images', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createBackupMultiplier: (payload: { source_target: string; count: number; include_list: boolean }) =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/channels/multiplier', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  probeRoles: (source_id: string, dest_id: string) =>
    requestJson<{ ok: boolean; roles: RoleDiscoveryResult; snapshot: DashboardSnapshot }>(
      '/api/backups/probe-roles',
      { method: 'POST', body: JSON.stringify({ source_id, dest_id }) }
    ),

  startBackup: (source_id: string, dest_id: string) =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/backups/start', {
      method: 'POST',
      body: JSON.stringify({ source_id, dest_id }),
    }),

  checkCatchUp: (source_id: string, dest_id: string) =>
    requestJson<{
      ok: boolean;
      status: {
        source_id: string;
        dest_id: string;
        source_title: string;
        dest_title: string;
        latest_source_id: number;
        last_scanned_id: number;
        estimated_new_messages: number;
        associated_list_title: string | null;
      };
    }>('/api/backups/catchup-check', {
      method: 'POST',
      body: JSON.stringify({ source_id, dest_id }),
    }),

  startCatchUp: (source_id: string, dest_id: string) =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/backups/catchup-start', {
      method: 'POST',
      body: JSON.stringify({ source_id, dest_id }),
    }),

  resolveUncertain: (payload: {
    source_id: string;
    dest_id: string;
    msg_id: number;
    action: 'skip' | 'retry';
  }) =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>('/api/uncertain/resolve', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  startListChannelBuild: (payload: {
    target: string;
    strict_photos_only: boolean;
    reset_progress: boolean;
  }) =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/catalogs/list-channel', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  startPdfCatalog: (payload: { target: string; style: 'photobook' | 'catalog' }) =>
    requestJson<{ ok: boolean; job: ActiveJobState }>('/api/catalogs/pdf', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deletePdf: (filename: string) =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>(`/api/pdfs/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    }),

  saveRebrand: (rules: RebrandRules) =>
    requestJson<{ ok: boolean; rules: RebrandRules; thumbnail_exists: boolean }>('/api/rebrand', {
      method: 'PUT',
      body: JSON.stringify(rules),
    }),

  previewRebrand: (sample: string, rules: RebrandRules, isMedia = true) =>
    requestJson<{ ok: boolean; output: string; length: number; limit: number }>(
      '/api/rebrand/preview',
      {
        method: 'POST',
        body: JSON.stringify({ sample, rules, is_media: isMedia }),
      }
    ),

  uploadThumbnail: async (file: File) => {
    const fd = new FormData();
    fd.append('thumbnail', file);
    const res = await fetch('/api/rebrand/thumbnail', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Thumbnail upload failed');
    return data as { ok: boolean; thumbnail_exists: boolean; snapshot: DashboardSnapshot };
  },

  importDatabase: async (file: File) => {
    const fd = new FormData();
    fd.append('database', file);
    const res = await fetch('/api/database/import', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Database import failed');
    return data as {
      ok: boolean;
      imported: { accounts: number; channels: number; history: number };
      snapshot: DashboardSnapshot;
    };
  },

  createDbBackup: () =>
    requestJson<{ ok: boolean; snapshot: DashboardSnapshot }>('/api/database/backup', { method: 'POST' }),

  runDbIntegrity: () =>
    requestJson<{ ok: boolean; ok_status?: boolean; detail: string; snapshot: DashboardSnapshot }>(
      '/api/database/integrity',
      { method: 'POST' }
    ),

  getLogs: () => requestJson<{ ok: boolean; lines: string[] }>('/api/logs'),
};

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  return `${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
}
