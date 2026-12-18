// 手机（安卓）「标记回听」（docs/keep-audio.md §8）：按素材列出电脑发来的原声（已下载可离线 / 待下载 / 下载失败可重试 / 已删本地），
// 点进去逐条回听标记。没有完整原片也能用；没下载的先读字幕。删本地下载只动手机上同步下载的片段。
import React, { useCallback, useEffect, useState } from 'react';
import { useT } from '../../utils/i18n';
import { keepPhoneStore, subscribeKeepPhone } from '../../utils/keepPhoneStore';
import { listPhoneKeep, removeLocalDownload, retryKeepDownload, type PhoneKeepEntry } from '../../utils/keepPhoneActions';
import { phoneCards, phoneOtherHeld } from '../../utils/syncKeepAudio';
import { notifySyncDirty } from '../../utils/syncMeta';
import { keepAudioRemove } from '../platform/desktop';
import { Header, btnSmall, btnSoft, sheet } from '../ui';
import { KeptPlayerView } from './KeptPlayerView';

export function stateText(e: PhoneKeepEntry, t: ReturnType<typeof useT>): string {
  if (e.state === 'offline') return t('keepSync.stateOffline');
  if (e.state === 'removed') return t('keepSync.stateRemoved');
  if (e.state === 'failed') return t('keepSync.stateFailed', { why: t(`keepSync.err_${['notfound', 'nospace', 'corrupt', 'decode', 'network'].includes(String(e.err)) ? e.err : 'other'}` as 'keepSync.err_other') });
  return t('keepSync.statePending', { ok: e.okFiles, all: e.totalFiles });
}

export const KeptPage: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const t = useT();
  const [list, setList] = useState<PhoneKeepEntry[] | null>(null);
  const [okFiles, setOkFiles] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const [l, f] = await Promise.all([listPhoneKeep(keepPhoneStore), keepPhoneStore.files()]);
      setList(l);
      setOkFiles(new Set(Object.keys(f.ok)));
    } catch (e) {
      console.error('[kept] list failed', e);
      setList([]);
    }
  }, []);
  useEffect(() => { void load(); return subscribeKeepPhone(() => { void load(); }); }, [load]);

  const entry = open ? list?.find(e => e.item.videoId === open) ?? null : null;
  if (entry) return <KeptPlayerView entry={entry} okFiles={okFiles} onBack={() => setOpen(null)} />;

  const retry = async (e: PhoneKeepEntry) => { await retryKeepDownload(keepPhoneStore, e.item.videoId); notifySyncDirty(); setNote(''); };
  const remove = async (e: PhoneKeepEntry) => {
    try {
      await removeLocalDownload(keepPhoneStore, e.item.videoId, { removeFiles: async n => { await keepAudioRemove(n); }, otherHeld: phoneOtherHeld, cards: phoneCards });
      setNote(t('keepSync.removed'));
    } catch (err) {
      console.error('[kept] remove failed', err);
      setNote(t('keepSync.err_other'));
    }
  };

  return (
    <div className="flex-1 flex flex-col pb-6" data-testid="kept-list">
      <Header title={t('keepSync.listTitle')} onBack={onBack} />
      {note && <p role="status" className="mx-4 mb-2 text-[13px] text-mute">{note}</p>}
      {list && list.length === 0 && <p className="px-6 pt-8 text-[14px] text-mute leading-relaxed text-center">{t('keepSync.listEmpty')}</p>}
      <div className="px-4 flex flex-col gap-3">
        {(list ?? []).map(e => (
          <div key={e.item.videoId} className={`${sheet} px-4 py-3.5 flex flex-col gap-2`} data-testid="kept-entry">
            <button type="button" className="text-left flex flex-col gap-0.5 disabled:opacity-60" disabled={!e.replay.length} onClick={() => setOpen(e.item.videoId)}>
              <span className="text-[15px] text-ink font-medium line-clamp-2">{e.item.title}</span>
              <span className="text-[13px] text-mute">
                {t('keepSync.marks', { n: e.replay.length })} · <span className={e.state === 'failed' ? 'text-accent' : ''}>{stateText(e, t)}</span>
              </span>
            </button>
            <div className="flex flex-wrap gap-2">
              {e.replay.length > 0 && e.state === 'offline' && (
                <button type="button" className={btnSmall} onClick={() => setOpen(e.item.videoId)}>{t('keepSync.open')}</button>
              )}
              {e.replay.length > 0 && e.state !== 'offline' && (
                <button type="button" className={btnSoft} onClick={() => setOpen(e.item.videoId)}>{t('keepSync.readText')}</button>
              )}
              {(e.state === 'failed' || e.state === 'removed') && (
                <button type="button" className={btnSoft} onClick={() => void retry(e)}>{t('keepSync.retry')}</button>
              )}
              {e.okFiles > 0 && e.state !== 'removed' && (
                <button type="button" className={btnSoft} onClick={() => void remove(e)}>{t('keepSync.remove')}</button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
