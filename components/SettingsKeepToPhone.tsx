// 设置 → 数据与同步 →「把保留的原声发到手机」（docs/keep-audio.md §8）：开关 + 说明、选发哪些素材（默认全部有清单的）与预计流量、
// 每集状态（本机已保存 / 等待上传 / 手机待下载 / 手机已验证可离线，手机状态来自手机回传的 have 列表）。只改配置与本机名单。
// 名单 / 进度读不出、暂存满时在这里说清楚（已暂停什么），进度读不出可显式「重置发送进度」。
import React, { useEffect, useState } from 'react';
import { useT } from '../utils/i18n';
import { getSyncConfig, saveSyncConfig, webDavTargetKey, type WebDavConfig } from '../utils/syncConfig';
import { notifySyncDirty } from '../utils/syncMeta';
import { listKeptEpisodes, type KeptEpisode } from '../utils/keepAudioManage';
import { getKeepExclude, keepExcludeStatus, keepSyncStateOk, loadKeepSyncState, resetKeepSyncState, setKeepExclude } from '../utils/keepSyncState';
import { subscribeSyncStatus } from '../utils/syncEngine';

const mb = (b: number) => (b / 1024 / 1024).toFixed(b < 10 * 1024 * 1024 ? 1 : 0);

const Switch: React.FC<{ checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }> = ({ checked, onChange, disabled, label }) => (
  <button
    type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} data-testid="keep-to-phone-toggle"
    onClick={e => { onChange(!checked); e.currentTarget.blur(); }}
    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${checked ? 'bg-accent' : 'bg-line'}`}
  >
    <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-[18px]' : 'translate-x-[3px]'}`} />
  </button>
);

type Status = 'stOff' | 'stLocal' | 'stUpload' | 'stPhoneWait' | 'stPhoneOk';

/** 一集的收发状态：手机状态取最近回传过的那台手机。 */
export function keepEpisodeStatus(cfg: WebDavConfig, videoId: string, excluded: boolean): Status {
  if (excluded) return 'stOff';
  if (!cfg.keepAudioToPhone || !cfg.enabled) return 'stLocal';
  const st = loadKeepSyncState(webDavTargetKey(cfg));
  const it = st?.items[videoId];
  if (!it) return 'stLocal';
  if (!it.ready) return 'stUpload';
  const phone = Object.values(st!.phones).filter(p => !p.readFailed).sort((a, b) => b.at - a.at)[0];
  if (!phone) return 'stPhoneWait';
  const have = new Set(phone.have);
  return it.files.every(f => have.has(f)) ? 'stPhoneOk' : 'stPhoneWait';
}

export const SettingsKeepToPhone: React.FC<{ cfg: WebDavConfig; busy?: boolean; onCfg: (c: WebDavConfig) => void }> = ({ cfg, busy, onCfg }) => {
  const t = useT();
  const [eps, setEps] = useState<KeptEpisode[] | null>(null);
  const [saved, setSaved] = useState<string[] | null>(getKeepExclude); // null = 名单读不出：发送已暂停
  const [tick, setTick] = useState(0);
  const on = !!cfg.keepAudioToPhone;

  // 开关关着时不读清单、不订阅同步（关 = 这块彻底不跑）。
  useEffect(() => {
    if (!on) return;
    let alive = true;
    listKeptEpisodes().then(r => { if (alive) setEps(r.episodes.filter(e => !e.gone)); }, () => { if (alive) setEps([]); });
    return () => { alive = false; };
  }, [tick, on]);
  useEffect(() => (on ? subscribeSyncStatus(() => setTick(n => n + 1)) : undefined), [on]);

  const toggle = (v: boolean) => {
    const next: WebDavConfig = { ...getSyncConfig(), keepAudioToPhone: v };
    saveSyncConfig(next);
    notifySyncDirty();
    onCfg(next);
  };
  const setEx = (ids: string[]) => { if (setKeepExclude(ids)) setSaved(ids); notifySyncDirty(); };
  // 名单读不出时按「都不发」显示（实际也没在发），用户重新勾选就写一份新的。
  const exclude = saved ?? (eps ?? []).map(e => e.videoId);
  const picked = (eps ?? []).filter(e => !exclude.includes(e.videoId));
  const stateOk = keepSyncStateOk();
  const stagedFull = on && !!loadKeepSyncState(webDavTargetKey(cfg))?.stagedFull;
  const reset = () => { if (resetKeepSyncState()) { setSaved(getKeepExclude()); notifySyncDirty(); setTick(n => n + 1); } };
  const total = picked.reduce((n, e) => n + e.bytes, 0);

  return (
    <div className="pt-2 border-t border-line/60 space-y-1.5" data-testid="keep-to-phone">
      <div className="flex items-center justify-between gap-3">
        <span className="text-ink font-medium">{t('keepSync.toggle')}</span>
        <Switch checked={on} disabled={busy} label={t('keepSync.toggle')} onChange={toggle} />
      </div>
      <p className="leading-relaxed">{t('keepSync.hint')}</p>
      {on && saved === null && (
        <p className="leading-relaxed text-accent" role="status" data-testid="keep-to-phone-authbad">
          {t(keepExcludeStatus() === 'paused' ? 'keepSync.authPaused' : 'keepSync.authBad')}
        </p>
      )}
      {on && !stateOk && (
        <p className="leading-relaxed text-accent" role="status" data-testid="keep-to-phone-statebad">
          {t('keepSync.stateBad')}{' '}
          <button type="button" className="underline underline-offset-4 hover:text-ink" onClick={reset}>{t('keepSync.stateReset')}</button>
        </p>
      )}
      {stagedFull && <p className="leading-relaxed" role="status" data-testid="keep-to-phone-stagedfull">{t('keepSync.stagedFull')}</p>}
      {on && eps && (eps.length === 0 ? <p className="leading-relaxed">{t('keepSync.none')}</p> : (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink">{t('keepSync.pick')}</span>
            <span className="flex gap-3">
              <button type="button" className="underline underline-offset-4 hover:text-accent" onClick={() => setEx([])}>{t('keepSync.pickAll')}</button>
              <button type="button" className="underline underline-offset-4 hover:text-accent" onClick={() => setEx(eps.map(e => e.videoId))}>{t('keepSync.pickNone')}</button>
            </span>
          </div>
          <p className="leading-relaxed" data-testid="keep-to-phone-estimate">{t('keepSync.estimate', { n: picked.length, mb: mb(total) })}</p>
          <ul className="max-h-56 overflow-y-auto divide-y divide-line/60 border border-line/60 rounded-md">
            {eps.map(e => {
              const ex = exclude.includes(e.videoId);
              const st = keepEpisodeStatus(cfg, e.videoId, ex);
              return (
                <li key={e.videoId} className="flex items-center gap-2 px-2.5 py-1.5">
                  <input
                    type="checkbox" checked={!ex} aria-label={e.title} className="accent-accent shrink-0"
                    onChange={() => setEx(ex ? exclude.filter(v => v !== e.videoId) : [...exclude, e.videoId])}
                  />
                  <span className="flex-1 min-w-0 truncate text-ink" title={e.title}>{e.title}</span>
                  <span className="shrink-0 text-mute tabular-nums">{t('keepSync.lines', { n: e.lines, mb: mb(e.bytes) })}</span>
                  <span className={`shrink-0 ${st === 'stPhoneOk' ? 'text-ink' : 'text-mute'}`} data-testid="keep-to-phone-status">{t(`keepSync.${st}`)}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
};
