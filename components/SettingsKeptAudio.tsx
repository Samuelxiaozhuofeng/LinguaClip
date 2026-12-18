// 设置 → 数据与同步 →「已保存原声」（docs/keep-audio.md §7）：每集占用、删除某集原声（说清影响 + 二次确认）、清理没人用的文件。
// 删除只走 utils/keepAudioManage.ts（持有者任一读不出就不删文件）；这里没有任何自动清扫。
import React, { useCallback, useEffect, useState } from 'react';
import { Btn, Seg, Stamp } from './ui';
import { getKeepVisualMode, KEEP_VISUAL_MODES, setKeepVisualMode, type KeepVisualMode } from '../utils/keepVisual';
import { dialog } from './Dialog';
import SettingsFold from './SettingsFold';
import { useT, type DictKey } from '../utils/i18n';
import {
  cleanOrphanFiles, dropKeptEpisode, keptImpact, listKeptEpisodes, originalFresh, planOrphanClean, type KeptEpisode,
} from '../utils/keepAudioManage';
import { subscribeKeepAudio } from '../utils/keepAudioStore';

const size = (b: number) => (b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : b < 1e9 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e9).toFixed(2)} GB`);
const WHY = new Set(['rows', 'rowsUnknown', 'backups', 'jobs', 'sync', 'list']);

type Listed = Awaited<ReturnType<typeof listKeptEpisodes>>;

const SettingsKeptAudio: React.FC<{ open: boolean; onOpenChange: (v: boolean) => void; highlighted: boolean }> = ({ open, onOpenChange, highlighted }) => {
  const t = useT();
  const [list, setList] = useState<Listed | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [vmode, setVmode] = useState<KeepVisualMode>(getKeepVisualMode);
  const why = (w: string) => (WHY.has(w) ? t(`keepSettings.why.${w}` as DictKey) : w);

  const load = useCallback(() => {
    listKeptEpisodes().then(l => { setList(l); setErr(null); }, e => { console.error(e); setErr(String(e instanceof Error ? e.message : e)); });
  }, []);
  useEffect(() => { load(); return subscribeKeepAudio(() => load()); }, [load]);

  const total = list ? list.episodes.reduce((n, e) => n + e.bytes, 0) : 0;
  const summary = err ? t('keepSettings.loadFailed', { why: err })
    : !list ? '…'
      : list.episodes.length + list.unknown.length === 0 ? t('keepSettings.summaryNone')
        : t('keepSettings.summary', { n: list.episodes.length + list.unknown.length, size: size(total) });

  const work = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (e) { console.error(e); await dialog.alert(t('keepSettings.title'), String(e instanceof Error ? e.message : e)); } finally { setBusy(false); load(); }
  };

  const remove = (ep: KeptEpisode) => work(async () => {
    const [hit, orig] = await Promise.all([keptImpact(ep.row), originalFresh(ep.row, ep.path)]);
    // 「原片还在、照常能播放」只在现场核对身份对上时说；路径上是别的文件 / 核对不了 → 明说可能没有别的声音了。
    const note = orig === 'ok' ? 'keepSettings.deleteBodyHere' : orig === 'gone' ? null : 'keepSettings.deleteBodyUnsure';
    const body = (hit.marks < 0 || hit.cards < 0 ? t('keepSettings.deleteBodyUnknown') : t('keepSettings.deleteBody', hit))
      + (note ? `\n\n${t(note)}` : '');
    if (!await dialog.confirm(t('keepSettings.deleteTitle', { name: ep.title }), body, { ok: t('keepSettings.deleteOk'), danger: true })) return;
    const r = await dropKeptEpisode(ep.videoId, ep.row.updatedAt);
    if (r.status === 'stale') { await dialog.alert(t('keepSettings.title'), t('keepSettings.stale')); return; }
    if (r.status !== 'ok') { await dialog.alert(t('keepSettings.title'), t('keepSettings.cannot', { why: r.why ?? r.status })); return; }
    const lines = [t('keepSettings.deleted', { n: r.removed })];
    if (r.filesUnknown) lines.push(t('keepSettings.deletedUnknown'));
    else if (r.held) lines.push(t('keepSettings.deletedHeld', { n: r.held }));
    await dialog.alert(t('keepSettings.title'), lines.join('\n'));
  });

  const clean = () => work(async () => {
    const plan = await planOrphanClean();
    if (plan.status === 'unknown') { await dialog.alert(t('keepSettings.clean'), t('keepSettings.cleanUnknown', { why: why(plan.why) })); return; }
    if (!plan.names.length) { await dialog.alert(t('keepSettings.clean'), t('keepSettings.cleanNone')); return; }
    if (!await dialog.confirm(t('keepSettings.cleanTitle'), t('keepSettings.cleanBody', { n: plan.names.length, size: size(plan.bytes) }), { ok: t('keepSettings.cleanOk'), danger: true })) return;
    const r = await cleanOrphanFiles(plan.names);
    await dialog.alert(t('keepSettings.clean'), r.status === 'ok' ? t('keepSettings.cleanDone', { n: r.removed }) : t('keepSettings.cleanUnknown', { why: why(r.why) }));
  });

  return (
    <SettingsFold id="s-kept-audio" title={t('keepSettings.title')} summary={summary} open={open} onOpenChange={onOpenChange} highlighted={highlighted}>
      <p className="text-xs text-mute">{t('keepSettings.hint')}</p>
      <div className="mt-3" data-testid="keep-visual">
        <span className="block text-sm font-medium">{t('keepVisual.title')}</span>
        <Seg<KeepVisualMode> size="sm" className="mt-2" value={vmode}
          options={KEEP_VISUAL_MODES.map(m => ({ value: m, label: t(`keepVisual.${m}`) }))}
          onChange={m => { setKeepVisualMode(m); setVmode(m); }} />
        <span className="block mt-1.5 text-xs text-mute leading-relaxed">{t(`keepVisual.${vmode}Hint`)} {t('keepVisual.hint')}</span>
      </div>
      {list && list.episodes.length + list.unknown.length > 0 && (
        <ul className="mt-3 divide-y divide-line" data-testid="kept-audio-list">
          {list.episodes.map(ep => (
            <li key={ep.videoId} className="py-2.5 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-sm text-ink truncate" title={ep.title}>{ep.title}</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-mute">
                  <span>{t('keepSettings.lines', { n: ep.lines })} · {t('keepSettings.segs', { n: ep.segs })} · {size(ep.bytes)}</span>
                  <Stamp tone={ep.orig === 'ok' ? 'shade' : 'accent-soft'}>{t(ep.orig === 'ok' ? 'keepSettings.here' : ep.orig === 'swapped' ? 'keepSettings.swapped' : 'keepSettings.notHere')}</Stamp>
                  {ep.gone && <Stamp tone="shade">{t('keepSettings.gone')}</Stamp>}
                </div>
              </div>
              <Btn size="sm" disabled={busy} onClick={() => { void remove(ep); }} aria-label={t('keepSettings.deleteAria', { name: ep.title })}>
                {t('keepSettings.delete')}
              </Btn>
            </li>
          ))}
          {list.unknown.map(u => (
            <li key={u.videoId} className="py-2.5">
              <div className="text-sm text-ink truncate">{u.title}</div>
              <div className="mt-1 text-xs text-mute">{t('keepSettings.unknown')}</div>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 flex justify-end">
        <Btn size="sm" disabled={busy} onClick={() => { void clean(); }}>{t('keepSettings.clean')}</Btn>
      </div>
    </SettingsFold>
  );
};

export default SettingsKeptAudio;
