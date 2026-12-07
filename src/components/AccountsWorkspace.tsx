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
      const res = await api.checkAccounts();
      await onRefresh();
      const loggedOut =
        res.summary?.logged_out_count ??
        res.snapshot.accounts.filter((a) => a.account_status === 'logged_out').length;
      const unreachable =
        res.summary?.unreachable_count ??
        res.snapshot.accounts.filter((a) => a.account_status === 'unreachable').length;
      const active =
        res.summary?.active_count ??
        res.snapshot.accounts.filter((a) => a.account_status === 'active').length;

      if (loggedOut > 0) {
        onNotify(
          'error',
          `${loggedOut} account(s) need re-login (${active} active${unreachable > 0 ? `, ${unreachable} unreachable` : ''}).`
        );
      } else if (unreachable > 0) {
        onNotify(
          'info',
          `${active} account(s) active, ${unreachable} temporarily unreachable.`
        );
      } else {
        onNotify('success', `All ${active} account session(s) verified active with Telegram.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Session check failed');
    } finally {
      setCheckingAll(false);
    }
  };

  const handleCheckOne = async (phone: string) => {
    setCheckingPhone(phone);
    try {
      const res = await api.checkAccounts(phone);
      await onRefresh();
      const acc = res.snapshot.accounts.find((a) => a.phone === phone);
      if (acc?.account_status === 'logged_out') {
        onNotify('error', `Account ${acc.masked_phone} session has expired — click Re-Login to reconnect.`);
      } else if (acc?.account_status === 'unreachable') {
        onNotify('info', `Account ${acc.masked_phone} is temporarily unreachable (${acc.status_detail || 'network issue'}).`);
      } else {
        onNotify('success', 'Account session verified active.');
      }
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
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F1F6FC]">Connected Telegram Accounts</h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Connect 2 or more accounts to enable automatic protected-channel relay and upload
              failover.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCheckAll}
              disabled={checkingAll || snapshot.accounts.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checkingAll ? 'animate-spin' : ''}`} />
              Check All Sessions
            </button>
            <button
              type="button"
              onClick={() => onOpenAddAccount()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Connect Account
            </button>
          </div>
        </div>

        {snapshot.accounts.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-[#A3B1C2]">No Telegram accounts connected yet.</p>
            <p className="text-xs text-[#728197] mt-1">
              Click Connect Account to sign in with your Telegram phone number and API keys.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2B3A] bg-[#111B28]/80 text-xs font-medium text-[#8F9FB2]">
                  <th className="py-3 px-6">Account</th>
                  <th className="py-3 px-4">Phone</th>
                  <th className="py-3 px-4">Session Health</th>
                  <th className="py-3 px-4">Last Verified</th>
                  <th className="py-3 px-6 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#182330] text-sm">
                {snapshot.accounts.map((acc) => {
                  const statusTone =
                    acc.account_status === 'active'
                      ? 'text-emerald-400'
                      : acc.account_status === 'logged_out'
                        ? 'text-red-400'
                        : acc.account_status === 'unreachable'
                          ? 'text-amber-400'
                          : 'text-[#728197]';
                  const statusText =
                    acc.account_status === 'active'
                      ? 'Active'
                      : acc.account_status === 'logged_out'
                        ? 'Needs Re-Login'
                        : acc.account_status === 'unreachable'
                          ? 'Unreachable'
                          : 'Not checked';
                  return (
                    <tr key={acc.phone} className="hover:bg-[#141F2D]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#F1F6FC]">
                          {acc.first_name || 'Telegram User'}
                        </div>
                        <div className="text-xs text-[#728197] mt-0.5">
                          {acc.username ? `@${acc.username}` : 'No username'}
                          {acc.premium ? ' · Telegram Premium' : ''}
                          {' · API ID '}
                          <span className="font-mono tabular-nums">{acc.api_id}</span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums text-[#A3B1C2]">
                        {acc.masked_phone}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className={`text-xs font-medium ${statusTone}`}>{statusText}</div>
                        {acc.status_detail && (
                          <div className="text-xs text-[#728197] mt-0.5 max-w-[240px] truncate">
                            {acc.status_detail}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums text-xs text-[#728197]">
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
                            className="px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] border border-[#293A4D] hover:bg-[#283544] rounded-lg transition-colors whitespace-nowrap"
                          >
                            {checkingPhone === acc.phone ? 'Checking...' : 'Check'}
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenAddAccount({ phone: acc.phone, api_id: acc.api_id })}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#38BDF8] border border-[#16C6F3]/25 bg-[#16C6F3]/10 hover:bg-[#16C6F3]/20 rounded-lg transition-colors whitespace-nowrap"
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
                              className="p-1.5 text-[#728197] hover:text-red-400 rounded-lg transition-colors"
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
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F1F6FC]">
              Account × Channel Permission Matrix
            </h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Live verified reading, posting, admin, and ownership permissions across all saved
              channels.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRefreshMatrix}
            disabled={jobBusy || snapshot.accounts.length === 0 || snapshot.channels.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Shield className="w-3.5 h-3.5" />
            Refresh All Permissions
          </button>
        </div>

        {snapshot.accounts.length === 0 || snapshot.channels.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#728197]">
            Connect accounts and register channels to populate the permission matrix.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2B3A] bg-[#111B28]/80 text-xs font-medium text-[#8F9FB2]">
                  <th className="py-3 px-6">Channel</th>
                  {snapshot.accounts.map((acc) => (
                    <th key={acc.phone} className="py-3 px-4 whitespace-nowrap">
                      {acc.first_name || acc.masked_phone}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#182330] text-sm">
                {snapshot.channels.map((ch) => (
                  <tr key={`${ch.channel_id}:${ch.channel_type}`} className="hover:bg-[#141F2D]/60">
                    <td className="py-3 px-6">
                      <div className="font-medium text-[#F1F6FC]">{ch.title}</div>
                      <div className="text-xs text-[#728197]">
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
                          tone = 'text-[#38BDF8] font-medium';
                        } else if (row.can_read) {
                          label = 'Read-Only';
                          tone = 'text-[#A3B1C2]';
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
