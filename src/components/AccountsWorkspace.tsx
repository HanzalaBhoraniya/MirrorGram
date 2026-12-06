import { useState } from 'react';
import { RefreshCw, Trash2, UserPlus, Shield, KeyRound } from 'lucide-react';
import type { DashboardSnapshot } from '../types.ts';
import { api } from '../lib/api.ts';

interface AccountsWorkspaceProps {
  snapshot: DashboardSnapshot;
  onRefresh: () => Promise<void>;
  onOpenAddAccount: (prefill?: { phone: string; api_id: number }) => void;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

export function AccountsWorkspace({
  snapshot,
  onRefresh,
  onOpenAddAccount,
  onNotify,
}: AccountsWorkspaceProps) {
  const [checkingPhone, setCheckingPhone] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const jobBusy = snapshot.job.status === 'running' || snapshot.job.status === 'stopping';

  const handleCheckAll = async () => {
    setCheckingAll(true);
    try {
      await api.checkAccounts();
      await onRefresh();
      onNotify('success', 'All account sessions verified with Telegram.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Session check failed');
    } finally {
      setCheckingAll(false);
    }
  };

  const handleCheckOne = async (phone: string) => {
    setCheckingPhone(phone);
    try {
      await api.checkAccounts(phone);
      await onRefresh();
      onNotify('success', 'Account session status refreshed.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Check failed');
    } finally {
      setCheckingPhone(null);
    }
  };

  const handleDelete = async (phone: string) => {
    try {
      await api.deleteAccount(phone);
      setConfirmDelete(null);
      await onRefresh();
      onNotify('info', 'Account removed from local database.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to remove account');
    }
  };

  const handleRefreshMatrix = async () => {
    try {
      await api.refreshPermissions();
      onNotify('success', 'Full Account × Channel permission refresh started.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to start refresh');
    }
  };

  // Build quick lookup for Account × Channel Matrix
  const accessLookup = new Map<string, (typeof snapshot.access)[number]>();
  for (const row of snapshot.access) {
    accessLookup.set(`${row.account_phone}:${row.channel_id}:${row.channel_type}`, row);
  }

  return (
    <div className="space-y-6">
      {/* Accounts Table */}
      <section className="bg-[#17212B] border border-[#232E3C] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#232E3C] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F5F5F5]">Connected Telegram Accounts</h2>
            <p className="text-xs text-[#7F91A4] mt-0.5">
              Connect 2 or more accounts to enable automatic protected-channel relay and upload
              failover.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCheckAll}
              disabled={checkingAll || snapshot.accounts.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checkingAll ? 'animate-spin' : ''}`} />
              Check All Sessions
            </button>
            <button
              type="button"
              onClick={() => onOpenAddAccount()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Connect Account
            </button>
          </div>
        </div>

        {snapshot.accounts.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-[#A8B7C5]">No Telegram accounts connected yet.</p>
            <p className="text-xs text-[#7F91A4] mt-1">
              Click Connect Account to sign in with your Telegram phone number and API keys.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#232E3C] bg-[#1E2A36]/70 text-xs font-medium text-[#8E9FAD]">
                  <th className="py-3 px-6">Account</th>
                  <th className="py-3 px-4">Phone</th>
                  <th className="py-3 px-4">Session Health</th>
                  <th className="py-3 px-4">Last Verified</th>
                  <th className="py-3 px-6 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2A36] text-sm">
                {snapshot.accounts.map((acc) => {
                  const statusTone =
                    acc.account_status === 'active'
                      ? 'text-emerald-400'
                      : acc.account_status === 'logged_out'
                        ? 'text-red-400'
                        : acc.account_status === 'unreachable'
                          ? 'text-amber-400'
                          : 'text-[#7F91A4]';
                  const statusText =
                    acc.account_status === 'active'
                      ? 'Active'
                      : acc.account_status === 'logged_out'
                        ? 'Needs Re-Login'
                        : acc.account_status === 'unreachable'
                          ? 'Unreachable'
                          : 'Not checked';
                  return (
                    <tr key={acc.phone} className="hover:bg-[#1E2A36]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#F5F5F5]">
                          {acc.first_name || 'Telegram User'}
                        </div>
                        <div className="text-xs text-[#7F91A4] mt-0.5">
                          {acc.username ? `@${acc.username}` : 'No username'}
                          {acc.premium ? ' · Telegram Premium' : ''}
                          {' · API ID '}
                          <span className="font-mono tabular-nums">{acc.api_id}</span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums text-[#A8B7C5]">
                        {acc.masked_phone}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className={`text-xs font-medium ${statusTone}`}>{statusText}</div>
                        {acc.status_detail && (
                          <div className="text-xs text-[#7F91A4] mt-0.5 max-w-[240px] truncate">
                            {acc.status_detail}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums text-xs text-[#7F91A4]">
                        {acc.last_checked_at
                          ? new Date(acc.last_checked_at * 1000).toLocaleString()
                          : 'Never'}
                      </td>
                      <td className="py-3.5 px-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleCheckOne(acc.phone)}
                            disabled={checkingPhone === acc.phone}
                            className="px-2.5 py-1.5 text-xs font-medium text-[#E2EBF3] bg-[#202B36] border border-[#2B3948] hover:bg-[#283544] rounded-lg transition-colors whitespace-nowrap"
                          >
                            {checkingPhone === acc.phone ? 'Checking...' : 'Check'}
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenAddAccount({ phone: acc.phone, api_id: acc.api_id })}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#6AB2F2] border border-[#3390EC]/30 bg-[#2B5278]/35 hover:bg-[#2B5278]/55 rounded-lg transition-colors whitespace-nowrap"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            Re-Login
                          </button>
                          {confirmDelete === acc.phone ? (
                            <button
                              type="button"
                              onClick={() => handleDelete(acc.phone)}
                              className="px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-500 rounded-lg transition-colors whitespace-nowrap"
                            >
                              Confirm Remove
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDelete(acc.phone)}
                              className="p-1.5 text-[#7F91A4] hover:text-red-400 rounded-lg transition-colors"
                              title="Remove account"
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

      {/* Account × Channel Permission Matrix (Option 12) */}
      <section className="bg-[#17212B] border border-[#232E3C] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#232E3C] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F5F5F5]">
              Account × Channel Permission Matrix
            </h2>
            <p className="text-xs text-[#7F91A4] mt-0.5">
              Live verified reading, posting, admin, and ownership permissions across all saved
              channels.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRefreshMatrix}
            disabled={jobBusy || snapshot.accounts.length === 0 || snapshot.channels.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Shield className="w-3.5 h-3.5" />
            Refresh All Permissions
          </button>
        </div>

        {snapshot.accounts.length === 0 || snapshot.channels.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#7F91A4]">
            Connect accounts and register channels to populate the permission matrix.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#232E3C] bg-[#1E2A36]/70 text-xs font-medium text-[#8E9FAD]">
                  <th className="py-3 px-6">Channel</th>
                  {snapshot.accounts.map((acc) => (
                    <th key={acc.phone} className="py-3 px-4 whitespace-nowrap">
                      {acc.first_name || acc.masked_phone}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2A36] text-sm">
                {snapshot.channels.map((ch) => (
                  <tr key={`${ch.channel_id}:${ch.channel_type}`} className="hover:bg-[#1E2A36]/60">
                    <td className="py-3 px-6">
                      <div className="font-medium text-[#F5F5F5]">{ch.title}</div>
                      <div className="text-xs text-[#7F91A4]">
                        {ch.channel_type === 'source' ? 'Source' : 'Destination'} ·{' '}
                        <span className="font-mono tabular-nums">{ch.channel_id}</span>
                      </div>
                    </td>
                    {snapshot.accounts.map((acc) => {
                      const row = accessLookup.get(
                        `${acc.phone}:${ch.channel_id}:${ch.channel_type}`
                      );
                      let label = 'Not checked';
                      let tone = 'text-[#64778A]';
                      if (row) {
                        if (row.access_state === 'no_access') {
                          label = 'No access';
                          tone = 'text-red-400';
                        } else if (row.access_state === 'unreachable') {
                          label = 'Unreachable';
                          tone = 'text-amber-400';
                        } else if (row.is_owner) {
                          label = 'Owner';
                          tone = 'text-emerald-400 font-medium';
                        } else if (row.is_admin) {
                          label = 'Admin';
                          tone = 'text-emerald-400 font-medium';
                        } else if (row.can_post) {
                          label = 'Can Post';
                          tone = 'text-[#6AB2F2] font-medium';
                        } else if (row.can_read) {
                          label = 'Read-Only';
                          tone = 'text-[#A8B7C5]';
                        }
                      }
                      return (
                        <td key={acc.phone} className={`py-3 px-4 text-xs whitespace-nowrap ${tone}`}>
                          {label}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
