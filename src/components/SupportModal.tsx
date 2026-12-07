import { useState } from 'react';
import { Check, Copy, Download, ExternalLink, Heart, Smartphone, X } from 'lucide-react';
import {
  getUpiQrSvgMarkup,
  UPI_DEEP_LINK,
  UPI_ID,
  UpiQrCodeSvg,
} from './BrandAssets.tsx';

interface SupportModalProps {
  open: boolean;
  onClose: () => void;
  onNotify?: (kind: 'success' | 'error' | 'info', message: string) => void;
}

export function SupportModal({ open, onClose, onNotify }: SupportModalProps) {
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const handleCopyUpi = async () => {
    try {
      await navigator.clipboard.writeText(UPI_ID);
      setCopied(true);
      onNotify?.('success', `Copied UPI ID: ${UPI_ID}`);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      onNotify?.('info', `UPI ID: ${UPI_ID}`);
    }
  };

  const handleDownloadQr = () => {
    const svgMarkup = getUpiQrSvgMarkup();
    const isAndroid = /Android/i.test(navigator.userAgent || '');
    const link = document.createElement('a');
    link.download = 'latens0x-upi-qr.svg';

    if (isAndroid) {
      link.href = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } else {
      const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      link.href = url;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
    onNotify?.('success', 'Saved UPI QR code to your device.');
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="support-modal-title"
    >
      <div
        className="w-full sm:max-w-[400px] bg-[#191C23] border-t sm:border border-[#87929A]/25 rounded-t-2xl sm:rounded-xl p-6 pb-8 sm:pb-6 shadow-2xl relative"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile bottom-sheet grab handle */}
        <div className="w-10 h-1 bg-[#87929A]/40 rounded-full mx-auto mb-4 sm:hidden" />

        {/* Close Button */}
        <button
          type="button"
          onClick={onClose}
          className="absolute top-4 right-4 w-8 h-8 rounded-lg bg-[#272A31] hover:bg-[#32353C] flex items-center justify-center text-[#BDC8D1] hover:text-[#E0E2EC] transition-colors"
          aria-label="Close support popup"
        >
          <X className="w-4 h-4" />
        </button>

        {/* Header */}
        <div className="flex flex-col items-center text-center">
          <div className="w-10 h-10 rounded-full bg-[#38BDF8]/15 border border-[#8ED5FF]/30 flex items-center justify-center text-[#8ED5FF] mb-3">
            <Heart className="w-5 h-5 fill-[#8ED5FF]/25" />
          </div>
          <h2
            id="support-modal-title"
            className="font-display font-bold text-lg text-[#E0E2EC]"
          >
            Support @latens0x
          </h2>
          <p className="text-xs text-[#BDC8D1] mt-1 leading-relaxed max-w-[310px]">
            MirrorGram is 100% free, local-first, and has zero ads. If it saved you hours of
            manual channel backups, consider buying me a coffee.
          </p>
        </div>

        {/* Scannable UPI QR Code Frame */}
        <div className="mt-5 flex justify-center">
          <div className="p-2.5 bg-[#E0E2EC] rounded-xl shadow-md border border-[#87929A]/30">
            <div className="w-48 h-48 rounded-lg overflow-hidden">
              <UpiQrCodeSvg className="w-full h-full" />
            </div>
          </div>
        </div>
        <p className="mt-2 text-center text-[11px] text-[#BDC8D1]">
          Scan with GPay, PhonePe, Paytm, BHIM, or any UPI app
        </p>

        {/* Visible UPI ID + Copy Button */}
        <div className="mt-3 bg-[#10131A] border border-[#87929A]/25 rounded-lg p-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0 pl-1">
            <div className="text-[10px] uppercase tracking-wider text-[#BDC8D1] font-semibold">
              UPI ID
            </div>
            <div className="text-xs font-mono text-[#E0E2EC] truncate select-all">
              {UPI_ID}
            </div>
          </div>
          <button
            type="button"
            onClick={handleCopyUpi}
            className={`px-3 py-1.5 rounded-md font-semibold text-xs transition-colors flex items-center gap-1.5 shrink-0 ${
              copied
                ? 'bg-[#123128] text-[#6EE7B7] border border-[#6EE7B7]/30'
                : 'bg-[#272A31] hover:bg-[#32353C] text-[#E0E2EC] border border-[#87929A]/20'
            }`}
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5" />
                Copied!
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                Copy
              </>
            )}
          </button>
        </div>

        {/* Mobile-Only One-Tap Open UPI App Button + Save QR Code */}
        <div className="mt-3 flex flex-col gap-2.5">
          <a
            href={UPI_DEEP_LINK}
            className="sm:hidden w-full py-2.5 px-3 bg-[#38BDF8] hover:bg-[#8ED5FF] text-[#002B3D] font-semibold text-xs rounded-lg transition-colors flex items-center justify-center gap-1.5 shadow-sm"
          >
            <Smartphone className="w-4 h-4 shrink-0" />
            <span>Open UPI App</span>
            <ExternalLink className="w-3 h-3 shrink-0 opacity-75" />
          </a>
          <button
            type="button"
            onClick={handleDownloadQr}
            className="w-full py-2.5 px-3 bg-[#272A31] hover:bg-[#32353C] text-[#E0E2EC] border border-[#87929A]/20 font-semibold text-xs rounded-lg transition-colors flex items-center justify-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>Save QR Code</span>
          </button>
        </div>

        {/* Footer Attribution */}
        <div className="mt-5 pt-3.5 border-t border-[#87929A]/15 flex items-center justify-between text-[11px] text-[#BDC8D1]">
          <span>Zero ads · Free forever</span>
          <div className="flex items-center gap-2">
            <a
              href="https://t.me/latens0x"
              target="_blank"
              rel="noreferrer"
              className="text-[#E0E2EC] font-medium hover:text-[#8ED5FF] transition-colors"
            >
              @latens0x
            </a>
            <span>·</span>
            <a
              href="https://t.me/timepass37"
              target="_blank"
              rel="noreferrer"
              className="text-[#8ED5FF] font-semibold hover:underline"
            >
              Join @timepass37
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
