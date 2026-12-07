import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Search,
  Download,
  Plus,
  CopyPlus,
  ArrowLeftRight,
  Wrench,
  Pin,
  Trash2,
  X,
  RotateCcw,
  Check,
  AlertTriangle,
} from 'lucide-react';
import type { ChannelDTO, DashboardSnapshot } from '../types.ts';
import { api } from '../lib/api.ts';

interface ChannelsWorkspaceProps {
  snapshot: DashboardSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

type ChannelFilter = 'all' | 'sources' | 'active_dest' | 'completed' | 'lists';

interface DialogOption {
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
}

export function ChannelsWorkspace({
  snapshot,
  onRefresh,
  onNotify,
}: ChannelsWorkspaceProps) {
  const [filter, setFilter] = useState<ChannelFilter>('all');
  const [search, setSearch] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  // Import from Dialogs modal state
  const [importOpen, setImportOpen] = useState(false);
  const [importPhone, setImportPhone] = useState(snapshot.accounts[0]?.phone || '');
  const [dialogsOwnerPhone, setDialogsOwnerPhone] = useState(snapshot.accounts[0]?.phone || '');
  const [dialogsLoading, setDialogsLoading] = useState(false);
  const [dialogs, setDialogs] = useState<DialogOption[]>([]);
  const [dialogSearch, setDialogSearch] = useState('');
  const [selectedDialogs, setSelectedDialogs] = useState<Record<string, 'source' | 'destination'>>({});
  const [importing, setImporting] = useState(false);
  const dialogRequestSeq = useRef(0);

  // Add Manually modal state
  const [manualOpen, setManualOpen] = useState(false);
  const [manualLocator, setManualLocator] = useState('');
  const [manualType, setManualType] = useState<'source' | 'destination'>('source');
  const [manualBusy, setManualBusy] = useState(false);

  // Multiplier modal state (Option 17)
  const [multOpen, setMultOpen] = useState(false);
  const [multMode, setMultMode] = useState<'saved' | 'outside'>('saved');
  const [multSavedId, setMultSavedId] = useState('');
  const [multOutside, setMultOutside] = useState('');
  const [multCount, setMultCount] = useState(2);
  const [multIncludeList, setMultIncludeList] = useState(true);
  const [multBusy, setMultBusy] = useState(false);

  // Pin Images modal state (Option 9)
  const [pinChannel, setPinChannel] = useState<ChannelDTO | null>(null);
  const [pinLimit, setPinLimit] = useState(10);
  const [pinSilent, setPinSilent] = useState(true);
  const [pinBusy, setPinBusy] = useState(false);

  const jobBusy = snapshot.job.status === 'running' || snapshot.job.status === 'stopping';

  useEffect(() => {
    const stillExists = snapshot.accounts.some((a) => a.phone === importPhone);
    if (!stillExists) {
      setImportPhone(snapshot.accounts[0]?.phone || '');
    }
  }, [snapshot.accounts, importPhone]);

  const filteredChannels = snapshot.channels.filter((ch) => {
    if (filter === 'sources' && (ch.channel_type !== 'source' || ch.is_list)) return false;
    if (filter === 'active_dest' && (ch.channel_type !== 'destination' || ch.is_list || ch.is_completed === 1))
      return false;
    if (filter === 'completed' && ch.is_completed !== 1) return false;
    if (filter === 'lists' && !ch.is_list) return false;

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        ch.title.toLowerCase().includes(q) ||
        ch.channel_id.toLowerCase().includes(q) ||
        (ch.username || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const handleToggleType = async (ch: ChannelDTO) => {
    const key = `toggle:${ch.channel_id}:${ch.channel_type}`;
    setBusyKey(key);
    try {
      await api.toggleChannelType(ch.channel_id, ch.channel_type);
      await onRefresh();
      onNotify(
        'success',
        `Switched "${ch.title}" to ${ch.channel_type === 'source' ? 'Destination' : 'Source'}.`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to switch channel role');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRepair = async (ch: ChannelDTO) => {
    const key = `repair:${ch.channel_id}:${ch.channel_type}`;
    setBusyKey(key);
    try {
      const res = await api.repairChannel(ch.channel_id, ch.channel_type);
      await onRefresh();
      onNotify(
        'success',
        `Verified "${res.title}" across ${res.verifiedAccounts} account(s).`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Entity repair failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (ch: ChannelDTO) => {
    const key = `remove:${ch.channel_id}:${ch.channel_type}`;
    setBusyKey(key);
    try {
      await api.removeChannel(ch.channel_id, ch.channel_type);
      setConfirmRemove(null);
      await onRefresh();
      onNotify('info', `Removed "${ch.title}" from the local directory.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to remove channel');
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenImport = async () => {
    const validPhone = snapshot.accounts.some((a) => a.phone === importPhone)
      ? importPhone
      : snapshot.accounts[0]?.phone || '';
    setImportPhone(validPhone);
    setDialogsOwnerPhone(validPhone);
    setDialogs([]);
    setSelectedDialogs({});
    setDialogSearch('');
    setImportOpen(true);
    if (validPhone) {
      await loadDialogsFor(validPhone);
    }
  };

  const loadDialogsFor = async (phone: string) => {
    const reqId = ++dialogRequestSeq.current;
    setDialogsLoading(true);
    setDialogsOwnerPhone(phone);
    setDialogs([]);
    setSelectedDialogs({});
    try {
      const res = await api.getAccountDialogs(phone);
      if (dialogRequestSeq.current !== reqId) return;
      setDialogsOwnerPhone(phone);
      setDialogs(res.dialogs);
    } catch (err) {
      if (dialogRequestSeq.current !== reqId) return;
      onNotify('error', err instanceof Error ? err.message : 'Failed to load Telegram channels');
    } finally {
      if (dialogRequestSeq.current === reqId) {
        setDialogsLoading(false);
      }
    }
  };

  const toggleDialogSelection = (d: DialogOption) => {
    setSelectedDialogs((prev) => {
      const next = { ...prev };
      if (next[d.channel_id]) {
        delete next[d.channel_id];
      } else {
        next[d.channel_id] = d.can_post ? 'destination' : 'source';
      }
      return next;
    });
  };

  const handleConfirmImport = async () => {
    const entries = Object.entries(selectedDialogs);
    const targetAccountPhone = dialogsOwnerPhone || importPhone;
    if (!targetAccountPhone || entries.length === 0 || dialogsLoading) return;
    setImporting(true);
    try {
      const items = entries
        .map(([channelId, channelType]) => {
          const d = dialogs.find((x) => x.channel_id === channelId);
          if (!d) return null;
          return {
            channel_id: d.channel_id,
            title: d.title,
            username: d.username,
            access_hash: d.access_hash,
            channel_type: channelType,
            can_read: d.can_read,
            can_post: d.can_post,
            is_admin: d.is_admin,
            is_owner: d.is_owner,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const res = await api.importChannels({ account_phone: targetAccountPhone, items });
      await onRefresh();
      setImportOpen(false);
      onNotify('success', `Imported ${res.imported} channel(s) into your directory.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Channel import failed');
    } finally {
      setImporting(false);
    }
  };

  const handleManualSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!manualLocator.trim()) return;
    setManualBusy(true);
    try {
      await api.registerChannelManual(manualLocator.trim(), manualType);
      await onRefresh();
      setManualLocator('');
      setManualOpen(false);
      onNotify('success', 'Channel resolved and registered across connected accounts.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not resolve channel');
    } finally {
      setManualBusy(false);
    }
  };

  const handleMultiplierSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const target = multMode === 'saved' ? multSavedId : multOutside.trim();
    if (!target) {
      onNotify('error', 'Select a source channel or enter a channel link/ID first.');
      return;
    }
    setMultBusy(true);
    try {
      await api.createBackupMultiplier({
        source_target: target,
        count: multCount,
        include_list: multIncludeList,
      });
      setMultOpen(false);
      onNotify('success', `Backup channel creation started (${multCount} copy/copies).`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to start channel multiplier');
    } finally {
      setMultBusy(false);
    }
  };

  const handlePinSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pinChannel) return;
    setPinBusy(true);
    try {
      await api.pinImages({
        channel_id: pinChannel.channel_id,
        limit: pinLimit,
        silent: pinSilent,
      });
      setPinChannel(null);
      onNotify('success', `Started pinning up to ${pinLimit} image(s) in "${pinChannel.title}".`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to start image pinning');
    } finally {
      setPinBusy(false);
    }
  };

  const handleResolveUncertain = async (
    source_id: string,
    dest_id: string,
    msg_id: number,
    action: 'skip' | 'retry'
  ) => {
    const key = `uncertain:${source_id}:${dest_id}:${msg_id}`;
    setBusyKey(key);
    try {
      await api.resolveUncertain({ source_id, dest_id, msg_id, action });
      await onRefresh();
      onNotify(
        'success',
        action === 'retry'
          ? `Message #${msg_id} queued for retry and cursor rewound safely.`
          : `Message #${msg_id} marked as resolved.`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update uncertain record');
    } finally {
      setBusyKey(null);
    }
  };

  const counts = {
    all: snapshot.channels.length,
    sources: snapshot.channels.filter((c) => c.channel_type === 'source' && !c.is_list).length,
    active_dest: snapshot.channels.filter(
      (c) => c.channel_type === 'destination' && !c.is_list && c.is_completed !== 1
    ).length,
    completed: snapshot.channels.filter((c) => c.is_completed === 1).length,
    lists: snapshot.channels.filter((c) => c.is_list).length,
  };

  const visibleDialogs = dialogs.filter((d) => {
    if (!dialogSearch.trim()) return true;
    const q = dialogSearch.trim().toLowerCase();
    return (
      d.title.toLowerCase().includes(q) ||
      d.channel_id.toLowerCase().includes(q) ||
      (d.username || '').toLowerCase().includes(q)
    );
  });

  const nonListSources = useMemo(() => {
    const map = new Map<
      string,
      { channel_id: string; title: string; roles: Array<'source' | 'destination'> }
    >();
    for (const c of snapshot.channels) {
      if (c.is_list) continue;
      const existing = map.get(c.channel_id);
      if (!existing) {
        map.set(c.channel_id, {
          channel_id: c.channel_id,
          title: c.title,
          roles: [c.channel_type],
        });
      } else if (!existing.roles.includes(c.channel_type)) {
        existing.roles.push(c.channel_type);
      }
    }
    return Array.from(map.values());
  }, [snapshot.channels]);

  return (
    <div className="space-y-6">
      {/* Main Channel Directory Card */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F1F6FC]">Channel Directory & Tools</h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Import source and destination channels, verify access hashes, pin photos, or spin up
              matching backup channels.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleOpenImport}
              disabled={snapshot.accounts.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              Import from Dialogs
            </button>
            <button
              type="button"
              onClick={() => setManualOpen(true)}
              disabled={snapshot.accounts.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Manually
            </button>
            <button
              type="button"
              onClick={() => {
                setMultSavedId(nonListSources[0]?.channel_id || '');
                setMultMode(nonListSources.length > 0 ? 'saved' : 'outside');
                setMultOpen(true);
              }}
              disabled={jobBusy || snapshot.accounts.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <CopyPlus className="w-3.5 h-3.5" />
              Auto-Create Backups
            </button>
          </div>
        </div>

        {/* Filter & Search Toolbar */}
        <div className="px-6 py-3 bg-[#111B28]/60 border-b border-[#1E2B3A] flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex flex-wrap items-center gap-1 bg-[#0B121B] p-1 rounded-lg border border-[#1E2B3A]">
            {(
              [
                ['all', `All (${counts.all})`],
                ['sources', `Sources (${counts.sources})`],
                ['active_dest', `Active Destinations (${counts.active_dest})`],
                ['completed', `Completed (${counts.completed})`],
                ['lists', `List Channels (${counts.lists})`],
              ] as Array<[ChannelFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  filter === key
                    ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                    : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-[#728197] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search title, @username, or ID..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
            />
          </div>
        </div>

        {filteredChannels.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-[#A3B1C2]">
              {snapshot.channels.length === 0
                ? 'No channels registered yet.'
                : 'No channels match this filter.'}
            </p>
            <p className="text-xs text-[#728197] mt-1">
              {snapshot.channels.length === 0
                ? 'Use Import from Dialogs to pick channels from a connected Telegram account, or Add Manually.'
                : 'Try switching the filter tab or clearing your search query.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2B3A] bg-[#111B28]/80 text-xs font-medium text-[#8F9FB2]">
                  <th className="py-3 px-6">Channel</th>
                  <th className="py-3 px-4">Role & Status</th>
                  <th className="py-3 px-4">Verified Accounts</th>
                  <th className="py-3 px-6 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#182330] text-sm">
                {filteredChannels.map((ch) => {
                  const rowKey = `${ch.channel_id}:${ch.channel_type}`;
                  const canPostCount = ch.access_summary.filter((a) => a.can_post).length;
                  const canReadCount = ch.access_summary.filter((a) => a.can_read).length;

                  return (
                    <tr key={rowKey} className="hover:bg-[#141F2D]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#F1F6FC]">{ch.title}</div>
                        <div className="text-xs text-[#728197] mt-0.5">
                          <span className="font-mono tabular-nums">{ch.channel_id}</span>
                          {ch.username ? ` · @${ch.username}` : ''}
                          {ch.is_list ? ' · List Index' : ''}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs whitespace-nowrap">
                        <div
                          className={
                            ch.channel_type === 'source'
                              ? 'font-medium text-[#38BDF8]'
                              : ch.is_completed === 1
                                ? 'font-medium text-emerald-400'
                                : 'font-medium text-[#DCE7F2]'
                          }
                        >
                          {ch.channel_type === 'source'
                            ? 'Source'
                            : ch.is_completed === 1
                              ? 'Destination · Completed'
                              : 'Destination · Active'}
                        </div>
                        {ch.progress && (
                          <div className="text-[#728197] font-mono tabular-nums mt-0.5">
                            {ch.progress.completed_count.toLocaleString()} done · cursor #
                            {ch.progress.last_scanned_id}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-[#A3B1C2]">
                        {ch.access_summary.length === 0 ? (
                          <span className="text-[#728197]">Not verified yet</span>
                        ) : (
                          <div>
                            <span className="font-mono tabular-nums text-[#F1F6FC]">
                              {canReadCount}
                            </span>{' '}
                            read ·{' '}
                            <span className="font-mono tabular-nums text-[#F1F6FC]">
                              {canPostCount}
                            </span>{' '}
                            post
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleToggleType(ch)}
                            disabled={busyKey === `toggle:${rowKey}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] hover:bg-[#283544] rounded-lg transition-colors whitespace-nowrap"
                            title="Switch between Source and Destination"
                          >
                            <ArrowLeftRight className="w-3.5 h-3.5" />
                            {ch.channel_type === 'source' ? 'Make Dest' : 'Make Source'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRepair(ch)}
                            disabled={busyKey === `repair:${rowKey}` || snapshot.accounts.length === 0}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] hover:bg-[#283544] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                            title="Validate and repair entity access hash"
                          >
                            <Wrench className="w-3.5 h-3.5" />
                            {busyKey === `repair:${rowKey}` ? 'Repairing...' : 'Repair'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPinChannel(ch);
                              setPinLimit(10);
                              setPinSilent(true);
                            }}
                            disabled={jobBusy || snapshot.accounts.length === 0}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] hover:bg-[#283544] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                            title="Pin latest images in this channel"
                          >
                            <Pin className="w-3.5 h-3.5" />
                            Pin Images
                          </button>
                          {confirmRemove === rowKey ? (
                            <button
                              type="button"
                              onClick={() => handleRemove(ch)}
                              disabled={busyKey === `remove:${rowKey}`}
                              className="px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-500 rounded-lg transition-colors whitespace-nowrap"
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmRemove(rowKey)}
                              className="p-1.5 text-[#728197] hover:text-red-400 rounded-lg transition-colors"
                              title="Remove channel"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Uncertain Transfers Recovery Queue (Option 13) */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <AlertTriangle
                className={`w-4 h-4 ${
                  snapshot.uncertain.length > 0 ? 'text-amber-400' : 'text-[#728197]'
                }`}
              />
              <h2 className="text-base font-semibold text-[#F1F6FC]">
                Uncertain Transfers Recovery Queue
              </h2>
            </div>
            <p className="text-xs text-[#728197] mt-0.5">
              Messages paused due to network drops or ambiguous Telegram confirmation. Rewind and
              retry safely, or mark resolved if already delivered.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-[#8F9FB2] whitespace-nowrap">
            {snapshot.uncertain.length} item(s)
          </span>
        </div>

        {snapshot.uncertain.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#728197]">
            No uncertain transfers waiting for recovery. Everything is clean.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2B3A] bg-[#111B28]/80 text-xs font-medium text-[#8F9FB2]">
                  <th className="py-3 px-6">Backup Pair</th>
                  <th className="py-3 px-4">Message ID</th>
                  <th className="py-3 px-4">Reason</th>
                  <th className="py-3 px-6 text-right">Recovery Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#182330] text-sm">
                {snapshot.uncertain.map((item) => {
                  const key = `uncertain:${item.source_id}:${item.dest_id}:${item.msg_id}`;
                  return (
                    <tr key={key} className="hover:bg-[#141F2D]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#F1F6FC]">
                          {item.source_title} → {item.dest_title}
                        </div>
                        <div className="text-xs text-[#728197] font-mono tabular-nums mt-0.5">
                          {new Date(item.timestamp * 1000).toLocaleString()}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums text-[#DCE7F2]">
                        #{item.msg_id}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-amber-400 max-w-md">
                        {item.detail || item.status}
                      </td>
                      <td className="py-3.5 px-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              handleResolveUncertain(
                                item.source_id,
                                item.dest_id,
                                item.msg_id,
                                'retry'
                              )
                            }
                            disabled={busyKey === key}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#38BDF8] bg-[#16C6F3]/10 hover:bg-[#16C6F3]/20 border border-[#16C6F3]/25 rounded-lg transition-colors whitespace-nowrap"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Retry & Rewind
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleResolveUncertain(
                                item.source_id,
                                item.dest_id,
                                item.msg_id,
                                'skip'
                              )
                            }
                            disabled={busyKey === key}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap"
                          >
                            <Check className="w-3.5 h-3.5" />
                            Mark Resolved
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Modal 1: Import from Account Dialogs */}
      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-3xl max-h-[85vh] flex flex-col bg-[#0E1520] border border-[#1E2B3A] rounded-xl shadow-2xl shadow-black/50 overflow-hidden">
            <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-[#F1F6FC]">
                  Import Channels from Telegram Account
                </h3>
                <p className="text-xs text-[#728197] mt-0.5">
                  Pick channels from your live Telegram dialogs and assign each as Source or
                  Destination.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="p-1.5 text-[#728197] hover:text-[#F1F6FC] rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-6 py-3 bg-[#141F2D]/60 border-b border-[#1E2B3A] flex flex-wrap items-center gap-3">
              <select
                value={importPhone}
                onChange={(e) => {
                  setImportPhone(e.target.value);
                  loadDialogsFor(e.target.value);
                }}
                className="px-3 py-1.5 text-xs bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
              >
                {snapshot.accounts.map((acc) => (
                  <option key={acc.phone} value={acc.phone}>
                    {acc.first_name || acc.masked_phone} ({acc.masked_phone})
                  </option>
                ))}
              </select>

              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-[#728197] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={dialogSearch}
                  onChange={(e) => setDialogSearch(e.target.value)}
                  placeholder="Filter channels..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-[#182330]">
              {dialogsLoading ? (
                <div className="py-12 text-center text-sm text-[#728197]">
                  Loading channels from Telegram...
                </div>
              ) : visibleDialogs.length === 0 ? (
                <div className="py-12 text-center text-sm text-[#728197]">
                  No channels found for this account.
                </div>
              ) : (
                visibleDialogs.map((d) => {
                  const chosenRole = selectedDialogs[d.channel_id];
                  return (
                    <div
                      key={d.channel_id}
                      className="px-6 py-3 flex items-center justify-between gap-4 hover:bg-[#141F2D]/60 transition-colors"
                    >
                      <label className="flex items-start gap-3 cursor-pointer flex-1 min-w-0">
                        <input
                          type="checkbox"
                          checked={Boolean(chosenRole)}
                          onChange={() => toggleDialogSelection(d)}
                          className="mt-1 h-4 w-4 rounded border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                        />
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-[#F1F6FC] truncate">
                            {d.title}
                          </div>
                          <div className="text-xs text-[#728197] mt-0.5">
                            <span className="font-mono tabular-nums">{d.channel_id}</span>
                            {d.username ? ` · @${d.username}` : ''}
                            {d.is_owner
                              ? ' · Owner'
                              : d.is_admin
                                ? ' · Admin'
                                : d.can_post
                                  ? ' · Can Post'
                                  : ' · Read-Only'}
                            {d.restricted ? ' · Protected' : ''}
                            {d.already_saved_as.length > 0
                              ? ` · Already saved (${d.already_saved_as.join(', ')})`
                              : ''}
                          </div>
                        </div>
                      </label>

                      {chosenRole && (
                        <select
                          value={chosenRole}
                          onChange={(e) =>
                            setSelectedDialogs((prev) => ({
                              ...prev,
                              [d.channel_id]: e.target.value as 'source' | 'destination',
                            }))
                          }
                          className="px-2.5 py-1 text-xs bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg shrink-0 focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                        >
                          <option value="source">Save as Source</option>
                          <option value="destination">Save as Destination</option>
                        </select>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className="px-6 py-4 border-t border-[#1E2B3A] bg-[#141F2D]/60 flex items-center justify-between gap-3">
              <span className="text-xs text-[#A3B1C2] font-mono tabular-nums">
                {Object.keys(selectedDialogs).length} selected
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] rounded-lg hover:bg-[#283544] transition-colors whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmImport}
                  disabled={importing || Object.keys(selectedDialogs).length === 0}
                  className="px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {importing ? 'Importing...' : 'Import Selected'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: Add Channel Manually */}
      {manualOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto bg-[#0E1520] border border-[#1E2B3A] rounded-xl shadow-2xl shadow-black/50">
            <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#F1F6FC]">Register Channel Manually</h3>
              <button
                type="button"
                onClick={() => setManualOpen(false)}
                className="p-1.5 text-[#728197] hover:text-[#F1F6FC] rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleManualSubmit} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Channel @username, t.me link, or numeric ID
                </label>
                <input
                  type="text"
                  value={manualLocator}
                  onChange={(e) => setManualLocator(e.target.value)}
                  placeholder="@mychannel, https://t.me/mychannel, or -1001234567890"
                  required
                  className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Channel Role
                </label>
                <select
                  value={manualType}
                  onChange={(e) => setManualType(e.target.value as 'source' | 'destination')}
                  className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                >
                  <option value="source">Source Channel (read from)</option>
                  <option value="destination">Destination Channel (backup to)</option>
                </select>
              </div>
              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setManualOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] rounded-lg hover:bg-[#283544] transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={manualBusy}
                  className="px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors disabled:opacity-50"
                >
                  {manualBusy ? 'Resolving...' : 'Register Channel'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal 3: Auto-Create Backup Channels Multiplier (Option 17) */}
      {multOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg max-h-[90dvh] overflow-y-auto bg-[#0E1520] border border-[#1E2B3A] rounded-xl shadow-2xl shadow-black/50">
            <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#F1F6FC]">
                Auto-Create Backup Channels
              </h3>
              <button
                type="button"
                onClick={() => setMultOpen(false)}
                className="p-1.5 text-[#728197] hover:text-[#F1F6FC] rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleMultiplierSubmit} className="p-6 space-y-4">
              <p className="text-xs text-[#A3B1C2] leading-relaxed">
                Automatically creates numbered destination channels matching your source title,
                copies the channel profile photo, promotes your other accounts as co-admins, and
                reuses existing channels if they already exist.
              </p>

              <div className="inline-flex items-center gap-1 bg-[#0B121B] p-1 rounded-lg border border-[#1E2B3A]">
                <button
                  type="button"
                  onClick={() => setMultMode('saved')}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    multMode === 'saved'
                      ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                      : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                  }`}
                >
                  Saved Channel
                </button>
                <button
                  type="button"
                  onClick={() => setMultMode('outside')}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    multMode === 'outside'
                      ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                      : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                  }`}
                >
                  Outside Link / ID
                </button>
              </div>

              {multMode === 'saved' ? (
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Reference Source Channel
                  </label>
                  <select
                    value={multSavedId}
                    onChange={(e) => setMultSavedId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  >
                    {nonListSources.map((ch) => (
                      <option key={ch.channel_id} value={ch.channel_id}>
                        {ch.title} ({ch.channel_id})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Outside Channel @username, t.me link, or ID
                  </label>
                  <input
                    type="text"
                    value={multOutside}
                    onChange={(e) => setMultOutside(e.target.value)}
                    placeholder="@sourcechannel or -100..."
                    className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Number of Backup Copies (1–20)
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={multCount}
                  onChange={(e) => setMultCount(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
                  className="w-32 px-3 py-2 text-sm font-mono tabular-nums bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#A3B1C2]">Creation Style</label>
                <label className="flex items-start gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="radio"
                    checked={!multIncludeList}
                    onChange={() => setMultIncludeList(false)}
                    className="mt-0.5 border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>Destination Channel Only (one backup channel per copy)</span>
                </label>
                <label className="flex items-start gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="radio"
                    checked={multIncludeList}
                    onChange={() => setMultIncludeList(true)}
                    className="mt-0.5 border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>
                    Destination + Matching Image List Channel (creates both backup and{' '}
                    <span className="font-mono text-[#F1F6FC]">&lt;Title&gt; list</span>)
                  </span>
                </label>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMultOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] rounded-lg hover:bg-[#283544] transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={multBusy}
                  className="px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors disabled:opacity-50"
                >
                  {multBusy ? 'Starting...' : 'Create Backup Channels'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal 4: Pin Images (Option 9) */}
      {pinChannel && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto bg-[#0E1520] border border-[#1E2B3A] rounded-xl shadow-2xl shadow-black/50">
            <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#F1F6FC]">Pin Images in Channel</h3>
              <button
                type="button"
                onClick={() => setPinChannel(null)}
                className="p-1.5 text-[#728197] hover:text-[#F1F6FC] rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handlePinSubmit} className="p-6 space-y-4">
              <p className="text-xs text-[#A3B1C2]">
                Channel: <span className="font-medium text-[#F1F6FC]">{pinChannel.title}</span>
              </p>
              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Maximum Images to Pin (1–200)
                </label>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={pinLimit}
                  onChange={(e) => setPinLimit(Math.max(1, Math.min(200, Number(e.target.value) || 1)))}
                  className="w-32 px-3 py-2 text-sm font-mono tabular-nums bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>
              <label className="flex items-center gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                <input
                  type="checkbox"
                  checked={pinSilent}
                  onChange={(e) => setPinSilent(e.target.checked)}
                  className="h-4 w-4 rounded border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                />
                <span>Pin silently (do not notify channel subscribers)</span>
              </label>
              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPinChannel(null)}
                  className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] rounded-lg hover:bg-[#283544] transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={pinBusy}
                  className="px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors disabled:opacity-50"
                >
                  {pinBusy ? 'Starting...' : 'Start Pinning'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
