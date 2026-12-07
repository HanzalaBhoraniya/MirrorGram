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

  const normalizePhoneInput = (raw: string): string => {
    const digits = raw.replace(/[^\d]/g, '');
    return digits ? `+${digits}` : '';
  };

  const handleStartAuth = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const normalizedPhone = normalizePhoneInput(phone.trim());
    const parsedApiId = Number(apiId.trim());
    const trimmedHash = apiHash.trim();

    if (!normalizedPhone || !/^\+\d{7,15}$/.test(normalizedPhone)) {
      setError('Enter your phone number in international format with country code (e.g. +15551234567).');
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
        phone: normalizedPhone,
        api_id: parsedApiId,
        api_hash: trimmedHash,
      });
      setPhone(res.phone || normalizedPhone);
      setAuthId(res.authId);
      setStep('code');
      onNotify('info', 'Verification code sent to your Telegram app.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send Telegram login code.');
    } finally {
      setBusy(false);
    }
  };

  const handleResendCode = async () => {
    setError(null);
    const normalizedPhone = normalizePhoneInput(phone.trim());
    const parsedApiId = Number(apiId.trim());
    const trimmedHash = apiHash.trim();
    if (!normalizedPhone || !Number.isInteger(parsedApiId) || trimmedHash.length < 16) {
      setStep('credentials');
      return;
    }
    setBusy(true);
    try {
      if (authId) {
        await api.cancelAccountAuth(authId).catch(() => {});
      }
      const res = await api.startAccountAuth({
        phone: normalizedPhone,
        api_id: parsedApiId,
        api_hash: trimmedHash,
      });
      setAuthId(res.authId);
      setPhoneCode('');
      onNotify('info', 'Requested a fresh verification code from Telegram.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resend verification code.');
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
      const msg = err instanceof Error ? err.message : 'Verification failed. Check the code and try again.';
      if (/PHONE_CODE_EXPIRED|expired|Login session expired/i.test(msg)) {
        setError('This verification code has expired. Click "Resend Code" below to get a fresh code.');
      } else {
        setError(msg);
      }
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-login-title"
    >
      <div className="w-full max-w-lg max-h-[90dvh] flex flex-col bg-[#0E1520] border border-[#1E2B3A] rounded-xl shadow-2xl shadow-black/50 overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <h2 id="account-login-title" className="text-base font-semibold text-[#F1F6FC]">
              {prefill ? 'Re-Login Telegram Account' : 'Connect Telegram Account'}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 text-[#728197] hover:text-[#F1F6FC] rounded-lg transition-colors"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Indicator */}
        <div className="px-6 py-3 bg-[#111B28]/80 border-b border-[#1E2B3A] flex items-center gap-3 text-xs">
          <span className={step === 'credentials' ? 'font-semibold text-[#38BDF8]' : 'text-[#728197]'}>
            1. Phone & API Keys
          </span>
          <span className="text-[#3A4A5C]">/</span>
          <span className={step === 'code' ? 'font-semibold text-[#38BDF8]' : 'text-[#728197]'}>
            2. Telegram Code
          </span>
          <span className="text-[#3A4A5C]">/</span>
          <span className={step === 'password' ? 'font-semibold text-[#38BDF8]' : 'text-[#728197]'}>
            3. 2FA Password (if enabled)
          </span>
        </div>

        <div className="p-6 overflow-y-auto">
          {error && (
            <div className="mb-4 px-3.5 py-2.5 text-xs text-red-200 bg-red-500/15 border border-red-500/35 rounded-lg">
              {error}
            </div>
          )}

          {step === 'credentials' && (
            <form onSubmit={handleStartAuth} className="space-y-4">
              <p className="text-xs text-[#A3B1C2] leading-relaxed">
                Sign in directly to Telegram from your device. Your session is stored locally in{' '}
                <span className="font-mono text-[#DCE7F2]">tele_manager.db</span> and never sent to
                third-party servers. Get your API ID and API Hash from{' '}
                <a
                  href="https://my.telegram.org/apps"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[#38BDF8] hover:text-[#89C4F8] underline"
                >
                  my.telegram.org
                  <ExternalLink className="w-3 h-3" />
                </a>{' '}
                under API Development Tools.
              </p>

              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Phone Number (with country code)
                </label>
                <input
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+15551234567"
                  autoComplete="tel"
                  required
                  className="w-full px-3 py-2 text-sm font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Telegram API ID
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={apiId}
                    onChange={(e) => setApiId(e.target.value)}
                    placeholder="12345678"
                    required
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Telegram API Hash
                  </label>
                  <input
                    type="password"
                    value={apiHash}
                    onChange={(e) => setApiHash(e.target.value)}
                    placeholder="32-character hash"
                    autoComplete="off"
                    required
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {busy ? 'Sending Code...' : 'Send Verification Code'}
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </form>
          )}

          {step === 'code' && (
            <form onSubmit={handleVerifyCode} className="space-y-4">
              <p className="text-xs text-[#A3B1C2] leading-relaxed">
                Check your Telegram app on another device or SMS for{' '}
                <span className="font-mono text-[#F1F6FC]">{phone}</span> and enter the 5-digit
                login code below.
              </p>

              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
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
                  className="w-full px-3 py-2.5 text-base font-mono tracking-widest bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>

              <div className="pt-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (authId) {
                        api.cancelAccountAuth(authId).catch(() => {});
                        setAuthId(null);
                      }
                      setPhoneCode('');
                      setStep('credentials');
                      setError(null);
                    }}
                    className="px-3 py-2 text-xs font-medium text-[#A3B1C2] hover:text-[#F1F6FC] transition-colors whitespace-nowrap shrink-0"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    onClick={handleResendCode}
                    disabled={busy}
                    className="px-3 py-2 text-xs font-medium text-[#38BDF8] hover:text-[#89C4F8] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    Resend Code
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleClose}
                    className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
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
              <p className="text-xs text-[#A3B1C2] leading-relaxed">
                This Telegram account is protected by Two-Step Verification. Enter your cloud
                password to finish signing in. Your password is never stored on disk.
              </p>

              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Telegram Cloud Password (2FA)
                </label>
                <input
                  type="password"
                  value={password2fa}
                  onChange={(e) => setPassword2fa(e.target.value)}
                  placeholder="Enter your 2FA password"
                  autoFocus
                  required
                  className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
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
