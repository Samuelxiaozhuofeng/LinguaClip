import React, { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Btn, Card } from './ui';
import { useT } from '../utils/i18n';
import { type WebDavConfig } from '../utils/syncConfig';
import { describeAi, describeTranscribe, encodePairBundle, pairableSecrets } from '../utils/pairBundle';
import { QR_MAX_BYTES, qrMatrix } from '../utils/qr';
import type { SafetyAlert } from '../utils/syncTypes';

const Tick: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label: string; detail?: string }> = ({ checked, onChange, label, detail }) => (
  <label className="flex items-start gap-2.5 text-sm text-ink cursor-pointer">
    <input type="checkbox" className="mt-0.5 w-4 h-4 accent-accent shrink-0" checked={checked} onChange={e => onChange(e.target.checked)} />
    <span className="min-w-0">
      {label}
      {detail && <span className="block text-xs text-mute break-all whitespace-pre-line">{detail}</span>}
    </span>
  </label>
);

// Pure React SVG QR code (zero dangerouslySetInnerHTML, 100% CSP safe) + pairing code copy modal.
// Carries the drive sync settings and/or the AI + transcription settings (docs/sync.md §6);
// opened from Settings → Sync ("Set Up Phone", both ticked) or Settings → AI ("Send to Phone", AI only).
export const SyncPairModal: React.FC<{ config: WebDavConfig | null; from?: 'sync' | 'ai'; onClose: () => void }> = ({ config, from = 'sync', onClose }) => {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const syncReady = !!config && config.enabled && !!config.url && !!config.username && !!config.password;
  const secrets = useMemo(pairableSecrets, []);
  const hasSecrets = !!(secrets.ai || secrets.tr);
  const [incSync, setIncSync] = useState(syncReady && from === 'sync');
  const [incAi, setIncAi] = useState(hasSecrets);

  const secretDetail = [
    secrets.ai ? describeAi(secrets.ai) : '',
    secrets.tr ? t('pair.trLine', { names: describeTranscribe(secrets.tr, { groq: 'Groq', bailian: t('pair.bailian'), custom: t('pair.customAsr') }) }) : '',
  ].filter(Boolean).join('\n');

  const code = useMemo(() => {
    const sync = incSync && syncReady ? config : null;
    if (!sync && !(incAi && hasSecrets)) return '';
    return encodePairBundle({ sync, ai: incAi ? secrets.ai : null, tr: incAi ? secrets.tr : null });
  }, [config, syncReady, incSync, incAi, hasSecrets, secrets]);
  const qr = useMemo(() => {
    if (!code || new TextEncoder().encode(code).length > QR_MAX_BYTES) return null;
    try {
      const mat = qrMatrix(code);
      const n = mat.length;
      const quiet = 4;
      const total = n + quiet * 2;
      const parts: string[] = [];
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) if (mat[r][c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
      // ≥ 3 px per module so a dense code still scans off a laptop screen.
      return { total, path: parts.join(''), px: Math.min(400, Math.max(208, total * 3)) };
    } catch {
      return null;
    }
  }, [code]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(id);
  }, [copied]);

  const copyCode = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      try {
        const el = document.createElement('textarea');
        el.value = code;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
        setCopied(true);
      } catch {
        // clipboard unavailable
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-[95] bg-black/40 flex items-center justify-center p-4 fade-in"
      onClick={onClose}
    >
      <Card
        data-testid="sync-pair-dialog"
        className="w-full max-w-md max-h-[92vh] overflow-y-auto shadow-lift text-left"
        role="dialog"
        aria-modal="true"
        aria-label={t(from === 'ai' ? 'pair.titleAi' : 'sync.pairTitle')}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-6 pt-6 pb-2">
          <h3 className="text-xl font-semibold leading-tight text-ink">{t(from === 'ai' ? 'pair.titleAi' : 'sync.pairTitle')}</h3>
          <p className="mt-2 text-sm text-mute leading-relaxed">{t('sync.pairDesc')}</p>
        </div>

        {(syncReady || hasSecrets) && (
          <div className="px-6 pt-2 flex flex-col gap-2.5" data-testid="pair-ticks">
            {syncReady && <Tick checked={incSync} onChange={setIncSync} label={t('pair.incSync')} detail={`${config!.username} · ${config!.url}`} />}
            {hasSecrets && <Tick checked={incAi} onChange={setIncAi} label={t('pair.incAi')} detail={secretDetail} />}
          </div>
        )}

        <div className="px-6 py-4 flex flex-col items-center gap-4">
          {qr && (
            <svg
              viewBox={`0 0 ${qr.total} ${qr.total}`}
              style={{ width: qr.px, height: qr.px }}
              className="max-w-full rounded-xl border border-line bg-white"
              shapeRendering="crispEdges"
              role="img"
              aria-label={t('sync.pairTitle')}
              data-testid="pair-qr"
            >
              <rect width={qr.total} height={qr.total} fill="#fff" />
              <path d={qr.path} fill="#111" />
            </svg>
          )}
          {!code && <p className="text-sm text-accent">{t('pair.nothing')}</p>}
          {code && !qr && <p className="text-sm text-accent text-center">{t('pair.tooLong')}</p>}
          <Btn tone="accent" disabled={!code} onClick={() => { void copyCode(); }}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
            {t(copied ? 'sync.pairCopied' : 'sync.pairCopy')}
          </Btn>
          <p className="text-xs text-mute text-center leading-relaxed bg-shade rounded-xl px-3.5 py-2.5 w-full">
            {t(incAi && hasSecrets ? 'pair.warnAi' : 'sync.pairWarn')}
          </p>
        </div>

        <div className="px-6 pt-1 pb-6 flex justify-end">
          <Btn onClick={onClose}>{t('sync.close')}</Btn>
        </div>
      </Card>
    </div>
  );
};

// First-sync / mass-deletion safety confirmation modal (blocks Esc/backdrop while merging).
export const SyncConfirmModal: React.FC<{
  alert: SafetyAlert;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ alert, busy, onConfirm, onCancel }) => {
  const t = useT();
  const isMass = alert.kind === 'massDeletion' || alert.massDeletion;
  const title = t(isMass ? 'sync.massDelTitle' : 'sync.firstSyncTitle');
  const body = isMass
    ? t('sync.massDelBody', {
      dropV: alert.dropVideos,
      dropC: alert.dropCards,
      localVideos: alert.localVideos,
      localCards: alert.localCards,
    })
    : t('sync.firstSyncBody', {
      localVideos: alert.localVideos,
      localCards: alert.localCards,
      addV: alert.summary.addedVideos,
      addC: alert.summary.addedCards,
    });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (!busy) onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  return (
    <div
      className="fixed inset-0 z-[96] bg-black/40 flex items-center justify-center p-4 fade-in"
      onClick={() => { if (!busy) onCancel(); }}
    >
      <Card
        data-testid="sync-confirm-dialog"
        className="w-full max-w-md shadow-lift text-left"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-6 pt-6 pb-2">
          <h3 className="text-xl font-semibold leading-tight text-ink">{title}</h3>
        </div>
        <p className="px-6 pb-5 text-sm text-mute leading-relaxed whitespace-pre-line">{body}</p>
        <div className="px-6 pt-1 pb-6 flex justify-end gap-3">
          <Btn disabled={busy} onClick={onCancel}>{t('sync.cancel')}</Btn>
          <Btn tone={isMass ? 'ink' : 'accent'} disabled={busy} onClick={onConfirm}>
            {busy && <Loader2 size={15} className="animate-spin" />}
            {t('sync.confirmMergeOk')}
          </Btn>
        </div>
      </Card>
    </div>
  );
};
