import { useEffect, useState, type FormEvent } from 'react';
import { X, KeyRound, ShieldCheck, ArrowRight, ExternalLink } from 'lucide-react';
import { api } from '../lib/api.ts';

interface AccountLoginModalProps {
  open: boolean;
  prefill?: { phone: string; api_id: number } | null;
  onClose: () => void;
  onSuccess: () => Promise<void>;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

type Step = 'credentials' | 'code' | 'password';

export function AccountLoginModal({
  open,
  prefill,
  onClose,
  onSuccess,
  onNotify,
}: AccountLoginModalProps) {
  const [step, setStep] = useState<Step>('credentials');
  const [phone, setPhone] = useState('');
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const [authId, setAuthId] = useState<string | null>(null);
  const [phoneCode, setPhoneCode] = useState('');
  const [password2fa, setPassword2fa] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setStep('credentials');
      setPhone(prefill?.phone || '');
      setApiId(prefill?.api_id ? String(prefill.api_id) : '');
      setApiHash('');
      setAuthId(null);
      setPhoneCode('');
      setPassword2fa('');
      setError(null);
      setBusy(false);
    }
  }, [open, prefill]);

  if (!open) return null;

  const handleClose = async () => {
    if (authId) {
      api.cancelAccountAuth(authId).catch(() => {});
    }
    setAuthId(null);
    onClose();
  };

  const handleStartAuth = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedPhone = phone.trim();
    const parsedApiId = Number(apiId.trim());
    const trimmedHash = apiHash.trim();

    if (!trimmedPhone || !trimmedPhone.startsWith('+')) {
      setError('Enter your phone number in international format, starting with + (e.g. +15551234567).');
      return;
    }
    if (!Number.isInteger(parsedApiId) || parsedApiId <= 0) {
      setError('Enter a valid numeric Telegram API ID from my.telegram.org.');
      return;
    }
    if (trimmedHash.length < 16) {
      setError('Enter your Telegram API Hash from my.telegram.org.');
      return;
    }

    setBusy(true);
    try {
      const res = await api.startAccountAuth({
        phone: trimmedPhone,
        api_id: parsedApiId,
        api_hash: trimmedHash,
      });
      setAuthId(res.authId);
      setStep('code');
      onNotify('info', 'Verification code sent to your Telegram app.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send Telegram login code.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async (e: FormEvent) => {
    e.preventDefault();
    if (!authId) return;
    setError(null);
    const code = phoneCode.trim();
    if (!code) {
      setError('Enter the verification code Telegram sent to your device.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.verifyAccountAuth({ authId, phoneCode: code });
      if (res.needsPassword) {
        setStep('password');
        onNotify('info', 'This account has Two-Step Verification enabled. Enter your cloud password.');
      } else {
        setAuthId(null);
        await onSuccess();
        onNotify('success', 'Telegram account connected and saved locally.');
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed. Check the code and try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!authId) return;
    setError(null);
    if (!password2fa) {
      setError('Enter your Telegram Two-Step Verification cloud password.');
      return;
    }
    setBusy(true);
    try {
      await api.verifyAccountAuth({ authId, password2fa });
      setAuthId(null);
      await onSuccess();
      onNotify('success', 'Telegram account connected with Two-Step Verification.');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Incorrect cloud password. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-login-title"
    >
      <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl shadow-lg overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-4 h-4 text-sky-600 shrink-0" />
            <h2 id="account-login-title" className="text-base font-semibold text-slate-900">
              {prefill ? 'Re-Login Telegram Account' : 'Connect Telegram Account'}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg transition-colors"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Indicator */}
        <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 flex items-center gap-3 text-xs">
          <span className={step === 'credentials' ? 'font-semibold text-sky-700' : 'text-slate-500'}>
            1. Phone & API Keys
          </span>
          <span className="text-slate-300">/</span>
          <span className={step === 'code' ? 'font-semibold text-sky-700' : 'text-slate-500'}>
            2. Telegram Code
          </span>
          <span className="text-slate-300">/</span>
          <span className={step === 'password' ? 'font-semibold text-sky-700' : 'text-slate-500'}>
            3. 2FA Password (if enabled)
          </span>
        </div>

        <div className="p-6">
          {error && (
            <div className="mb-4 px-3.5 py-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
              {error}
            </div>
          )}

          {step === 'credentials' && (
            <form onSubmit={handleStartAuth} className="space-y-4">
              <p className="text-xs text-slate-600 leading-relaxed">
                Sign in directly to Telegram from your computer. Your session is stored locally in{' '}
                <span className="font-mono text-slate-800">tele_manager.db</span> and never sent to
                third-party servers. Get your API ID and API Hash from{' '}
                <a
                  href="https://my.telegram.org/apps"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-sky-700 hover:text-sky-800 underline"
                >
                  my.telegram.org
                  <ExternalLink className="w-3 h-3" />
                </a>{' '}
                under API Development Tools.
              </p>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Phone Number (with country code)
                </label>
                <input
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+15551234567"
                  autoComplete="tel"
                  required
                  className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-600"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Telegram API ID
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={apiId}
                    onChange={(e) => setApiId(e.target.value)}
                    placeholder="12345678"
                    required
                    className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Telegram API Hash
                  </label>
                  <input
                    type="password"
                    value={apiHash}
                    onChange={(e) => setApiHash(e.target.value)}
                    placeholder="32-character hash"
                    autoComplete="off"
                    required
                    className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-600"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {busy ? 'Sending Code...' : 'Send Verification Code'}
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </form>
          )}

          {step === 'code' && (
            <form onSubmit={handleVerifyCode} className="space-y-4">
              <p className="text-xs text-slate-600 leading-relaxed">
                Check your Telegram app on another device or SMS for{' '}
                <span className="font-mono text-slate-900">{phone}</span> and enter the 5-digit
                login code below.
              </p>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Telegram Verification Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  value={phoneCode}
                  onChange={(e) => setPhoneCode(e.target.value)}
                  placeholder="12345"
                  autoFocus
                  required
                  className="w-full px-3 py-2.5 text-base font-mono tracking-widest bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-600"
                />
              </div>

              <div className="pt-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setStep('credentials');
                    setError(null);
                  }}
                  className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
                >
                  Back
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleClose}
                    className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {busy ? 'Verifying...' : 'Verify Code'}
                    <ShieldCheck className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </form>
          )}

          {step === 'password' && (
            <form onSubmit={handleVerifyPassword} className="space-y-4">
              <p className="text-xs text-slate-600 leading-relaxed">
                This Telegram account is protected by Two-Step Verification. Enter your cloud
                password to finish signing in. Your password is never stored on disk.
              </p>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Telegram Cloud Password (2FA)
                </label>
                <input
                  type="password"
                  value={password2fa}
                  onChange={(e) => setPassword2fa(e.target.value)}
                  placeholder="Enter your 2FA password"
                  autoFocus
                  required
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-600"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {busy ? 'Signing In...' : 'Complete Sign-In'}
                  <ShieldCheck className="w-3.5 h-3.5" />
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
