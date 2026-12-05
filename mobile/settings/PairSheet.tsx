// Phone sheet: read a desktop pairing code (scan it in the app or paste it), preview what it
// carries (drive sync / AI / transcription) and fill it in (docs/sync.md §6). The AI part
// replaces this phone's AI settings; a drive part then tests the connection and turns sync on.
import React, { useEffect, useMemo, useState } from 'react';
import { getAIConfig } from '../../utils/aiConfig';
import { useLang, useT } from '../../utils/i18n';
import { applyPairSecrets, decodePairBundle, describeAi, describeTranscribe } from '../../utils/pairBundle';
import { testAndEnableSync } from '../../utils/syncEngine';
import { formatSyncError } from '../SyncHost';
import { btnSoft } from '../ui';
import { PairScanner } from './PairScanner';
import { SheetActions, SheetShell } from './SyncDialogs';

export const PairSheet: React.FC<{
  open: boolean; onClose: () => void; onApplied: (msg: string, driveConnected: boolean) => void; startScanning?: boolean;
}> = ({ open, onClose, onApplied, startScanning = false }) => {
  const t = useT();
  const lang = useLang();
  const [raw, setRaw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [scanning, setScanning] = useState(false);
  const canScan = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  useEffect(() => {
    if (open) { setRaw(''); setErr(''); setBusy(false); setScanning(startScanning && canScan); }
    else setScanning(false);
  }, [open, startScanning, canScan]);
  const parsed = useMemo(() => (raw.trim() ? decodePairBundle(raw) : null), [raw]);
  const invalid = raw.trim().length > 0 && !parsed;
  const phoneHasAi = useMemo(() => open && !!getAIConfig().apiKey?.trim(), [open]);

  const readClipboard = async () => {
    setErr('');
    try { const text = await navigator.clipboard?.readText?.(); if (text) setRaw(text.trim()); }
    catch { /* user can paste manually */ }
  };

  const apply = async () => {
    if (!parsed || busy) return;
    setBusy(true); setErr(''); setScanning(false);
    const secrets = !!(parsed.ai || parsed.tr);
    try {
      if (secrets) applyPairSecrets(parsed);
      if (!parsed.sync) {
        onApplied(t('pair.appliedAi'), false);
        onClose();
        return;
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }
    try {
      const res = await testAndEnableSync({ ...parsed.sync, wifiOnlyAudio: parsed.sync.wifiOnlyAudio ?? true, enabled: true });
      const msg = res.existingDevices > 0 ? t('sync.connectedWithPeers', { n: res.existingDevices }) : t('sync.connected');
      onApplied(secrets ? `${msg}\n${t('pair.appliedAi')}` : msg, true);
      onClose();
    } catch (e) {
      const why = formatSyncError(e, t);
      setErr(secrets ? t('pair.syncFailedAiOk', { err: why }) : why);
    } finally { setBusy(false); }
  };

  const trNames = { groq: 'Groq', bailian: t('pair.bailian'), custom: t('pair.customAsr') };
  const preview = parsed ? [
    parsed.sync ? t('sync.pairPreview', { url: parsed.sync.url, user: parsed.sync.username, dir: parsed.sync.rootDir || 'LinguaClip' }) : '',
    parsed.ai ? t('pair.previewAi', { desc: describeAi(parsed.ai) }) : '',
    parsed.tr ? t('pair.trLine', { names: describeTranscribe(parsed.tr, trNames) }) : '',
  ].filter(Boolean).join('\n') : '';

  return (
    <SheetShell open={open} busy={busy} label={t('sync.pairPasteTitle')} testId="sync-paste-sheet" onClose={onClose}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[18px] font-semibold text-ink">{t('sync.pairPasteTitle')}</h2>
        <div className="flex gap-2">
          {canScan && !scanning && (
            <button type="button" disabled={busy} data-testid="pair-scan-btn" onClick={() => { setErr(''); setScanning(true); }} className={btnSoft}>
              {t('pair.scan')}
            </button>
          )}
          {typeof navigator !== 'undefined' && !!navigator.clipboard?.readText && (
            <button type="button" disabled={busy} onClick={() => void readClipboard()} className={btnSoft}>
              {lang === 'zh' ? '从剪贴板读取' : 'Read clipboard'}
            </button>
          )}
        </div>
      </div>
      {scanning && !busy && <PairScanner onResult={code => { setRaw(code); setScanning(false); }} onCancel={() => setScanning(false)} />}
      <textarea
        rows={3} value={raw} disabled={busy} placeholder={t('sync.pairPastePlaceholder')}
        autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onChange={e => { setRaw(e.target.value); setErr(''); }}
        className="rounded-xl border border-line px-3.5 py-2.5 text-[14px] font-mono bg-page outline-none focus:border-ink resize-none"
      />
      {invalid && <p role="alert" className="text-[13px] text-accent">{t('sync.pairPasteBad')}</p>}
      {parsed && (
        <div data-testid="pair-preview" className="rounded-xl bg-shade px-3.5 py-3 text-[13px] text-ink whitespace-pre-line break-all leading-relaxed">
          {preview}
          {parsed.ai && phoneHasAi && <span className="block pt-1.5 text-accent">{t('pair.replaceAi')}</span>}
        </div>
      )}
      {err && <p role="alert" className="text-[13px] text-accent leading-relaxed whitespace-pre-line">{err}</p>}
      <SheetActions
        busy={busy} confirmDisabled={!parsed} cancelLabel={t('sync.cancel')}
        confirmLabel={busy ? t('sync.testing') : t(parsed && !parsed.sync ? 'pair.applyAi' : 'sync.pairApply')}
        onCancel={onClose} onConfirm={() => void apply()}
      />
    </SheetShell>
  );
};
