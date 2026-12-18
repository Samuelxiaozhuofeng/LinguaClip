// 单集「保留原声，释放空间」对话框（docs/keep-audio.md §6）：预检明细 → 生成原声片段并校验（可取消、进度可见）→ 实际结果与逐条试听 →
// 用户确认 → 立即复核 → 移到废纸篓 / 外部文件请用户自己移走（在访达中显示 + 我已移走，重新检查）。生成后不会自动进入移走。
// 原片有多条音轨时预检里先选音轨（可试听，KeepTrackPick），选中的音轨贯穿生成、校验与授权。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { VideoRecord } from '../types';
import { Btn } from './ui';
import { useT, type DictKey } from '../utils/i18n';
import { revealInFolder } from '../utils/desktop';
import type { KeepPreflight } from '../utils/keepAudioPreflight';
import { confirmRelease, prepareRelease, preflightRelease, recheckExternal, switchToManual, type PrepareResult } from '../utils/keepAudioRelease';
import { releaseDeps } from '../utils/keepAudioReleaseRun';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { BlockerList, KeptLineList, LostCardList, ModalShell, PreflightFacts, fmtBytes } from './KeepReleaseParts';
import KeepTrackPick from './KeepTrackPick';

type View =
  | { k: 'loading' }
  | { k: 'loadFail'; err: string }
  | { k: 'pre'; pf: KeepPreflight; kept: KeepAudioRow | null }
  | { k: 'cutting'; pf: KeepPreflight; done: number; total: number; verifying: boolean }
  | { k: 'ready'; r: Extract<PrepareResult, { status: 'ready' }> }
  | { k: 'confirming' }
  | { k: 'trashed'; logPending: boolean }
  | { k: 'external'; path: string; still: boolean }
  | { k: 'moved' }
  | { k: 'stale'; why: string }
  | { k: 'trashFail'; err: string; path: string }
  | { k: 'fail'; err: string; lines: string[] };

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const KeepReleaseDialog: React.FC<{ record: VideoRecord; onClose: () => void; onChanged?: () => void }> = ({ record, onClose, onChanged }) => {
  const t = useT();
  const deps = useRef(releaseDeps()).current;
  const [view, setView] = useState<View>({ k: 'loading' });
  const ctl = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; ctl.current?.abort(); }; }, []);
  const show = (v: View) => { if (live.current) setView(v); };

  const trackRef = useRef<number | undefined>(undefined); // 用户选的音轨：重新检查、重试都沿用
  const [lostAck, setLostAck] = useState(false); // 「会没有原声的卡」名单看过并勾选了（每次重新检查都要重勾）
  const check = useCallback(async (track?: number) => {
    if (track !== undefined) trackRef.current = track;
    setLostAck(false);
    show({ k: 'loading' });
    try {
      const gathered = await deps.gather(record.id);
      const pf = await preflightRelease(record.id, { ...deps, gather: async () => gathered }, { track: trackRef.current });
      show({ k: 'pre', pf, kept: gathered.keep.status === 'ok' ? gathered.keep.row : null });
    } catch (e) { show({ k: 'loadFail', err: msg(e) }); }
  }, [record.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void check(); }, [check]);

  const start = async (pf: KeepPreflight) => {
    if (busy.current) return;
    busy.current = true;
    const c = new AbortController();
    ctl.current = c;
    show({ k: 'cutting', pf, done: 0, total: pf.plan?.segs.length ?? 0, verifying: false });
    try {
      const r = await prepareRelease(pf, deps, {
        signal: c.signal,
        onProgress: (done, total) => show({ k: 'cutting', pf, done, total, verifying: false }),
        onVerifying: () => show({ k: 'cutting', pf, done: 1, total: 1, verifying: true }),
      });
      onChanged?.();
      if (r.status === 'ready') show({ k: 'ready', r });
      else if (r.status === 'cancelled') await check();
      else if (r.status === 'blocked') show({ k: 'pre', pf: r.pf, kept: null });
      else if (r.status === 'skipped') await check();
      else show({ k: 'fail', err: r.err ? `${r.code}: ${r.err}` : r.code, lines: [...(r.failures ?? []).flatMap(f => f.lines.map(l => l.text)), ...(r.bad ?? []).map(b => b.text)].slice(0, 8) });
    } catch (e) { show({ k: 'fail', err: msg(e), lines: [] }); }
    finally { busy.current = false; ctl.current = null; }
  };

  const confirm = async (token: string, path: string) => {
    if (busy.current) return; // 连点：只有第一次算数
    busy.current = true;
    show({ k: 'confirming' });
    try {
      const r = await confirmRelease(token, deps);
      onChanged?.();
      if (r.status === 'trashed') show({ k: 'trashed', logPending: !!r.logPending });
      else if (r.status === 'external') show({ k: 'external', path: r.path, still: false });
      else if (r.status === 'trashFailed') show({ k: 'trashFail', err: r.err, path });
      else show({ k: 'stale', why: r.status === 'stale' ? r.why : 'token' });
    } catch (e) { show({ k: 'stale', why: msg(e) }); }
    finally { busy.current = false; }
  };

  const recheck = async (path: string) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await recheckExternal(record.id, path, deps);
      onChanged?.();
      if (r.status === 'released') show({ k: 'moved' });
      else show({ k: 'external', path, still: true });
    } finally { busy.current = false; }
  };

  const closeBtn = <Btn onClick={onClose}>{t('keepRel.close')}</Btn>;
  let body: React.ReactNode = null;
  let footer: React.ReactNode = closeBtn;
  const v = view;
  if (v.k === 'loading' || v.k === 'confirming') {
    body = <p className="flex items-center gap-2 text-mute"><Loader2 size={15} className="animate-spin" />{t(v.k === 'loading' ? 'keepRel.loading' : 'keepRel.confirming')}</p>;
    footer = null;
  } else if (v.k === 'loadFail') {
    body = <p>{t('keepRel.loadFail', { err: v.err })}</p>;
    footer = <>{closeBtn}<Btn tone="accent" onClick={() => void check()}>{t('keepRel.again')}</Btn></>;
  } else if (v.k === 'pre') {
    body = v.pf.status === 'done' ? <p data-keep-done="">{t('keepRel.alreadyDone')}</p> : (
      <>
        <KeepTrackPick pf={v.pf} onPick={tr => void check(tr)} />
        <PreflightFacts pf={v.pf} />
        <BlockerList pf={v.pf} />
        {v.pf.status === 'ready' && <LostCardList pf={v.pf} ack={lostAck} onAck={setLostAck} />}
        {v.kept && v.kept.lines.some(l => !l.lost) && <><p className="font-medium">{t('keepRel.keptPreview')}</p><KeptLineList row={v.kept} /></>}
      </>
    );
    footer = <>{closeBtn}{v.pf.status === 'ready'
      ? <Btn tone="accent" data-keep-start="" disabled={v.pf.lostCards.length > 0 && !lostAck} onClick={() => void start(v.pf)}>{t('keepRel.start')}</Btn>
      : v.pf.status !== 'done' && <Btn onClick={() => void check()}>{t('keepRel.again')}</Btn>}</>;
  } else if (v.k === 'cutting') {
    const pct = v.total ? Math.round((v.done / v.total) * 100) : 0;
    body = (
      <div className="space-y-2" data-keep-cutting="">
        <p className="text-mute">{v.verifying ? t('keepRel.verifying') : t('keepRel.cutting', { done: v.done, total: v.total })}</p>
        <div className="h-1.5 rounded-full bg-shade overflow-hidden"><div className="h-full bg-accent transition-[width]" style={{ width: `${v.verifying ? 100 : pct}%` }} /></div>
      </div>
    );
    footer = <Btn onClick={() => ctl.current?.abort()}>{t('keepRel.cancel')}</Btn>;
  } else if (v.k === 'ready') {
    const app = v.r.pf.owner.kind === 'app';
    body = (
      <>
        <p className="font-medium" data-keep-ready="">{t('keepRel.readyTitle')}</p>
        <p className="text-mute">{t('keepRel.readyLine', { covered: v.r.covered, bytes: fmtBytes(v.r.actualBytes) })}</p>
        <PreflightFacts pf={v.r.pf} />
        <LostCardList pf={v.r.pf} ack={lostAck} onAck={setLostAck} />
        <p className="font-medium">{t('keepRel.linesTitle')}</p>
        <KeptLineList row={v.r.row} />
      </>
    );
    footer = <>{closeBtn}<Btn tone="accent" data-keep-confirm="" disabled={v.r.pf.lostCards.length > 0 && !lostAck} onClick={() => void confirm(v.r.token, v.r.pf.path!)}>
      {app ? t('keepRel.confirmTrash', { name: v.r.pf.name }) : t('keepRel.confirmExternal')}</Btn></>;
  } else if (v.k === 'trashed' || v.k === 'moved') {
    body = (
      <div data-keep-result={v.k}>
        <p className="font-medium">{t(v.k === 'trashed' ? 'keepRel.trashedTitle' : 'keepRel.movedTitle')}</p>
        <p className="mt-1 text-mute">{t(v.k === 'trashed' ? 'keepRel.trashedBody' : 'keepRel.movedBody')}</p>
        {v.k === 'trashed' && <p className="mt-1 text-mute">{t('keepRel.trashNote')}</p>}
        {v.k === 'trashed' && v.logPending && <p className="mt-1 text-accent">{t('keepRel.logPending')}</p>}
      </div>
    );
  } else if (v.k === 'external') {
    body = (
      <div className="space-y-2" data-keep-result="external">
        <p className="font-medium">{t('keepRel.externalTitle')}</p>
        <p className="text-mute">{t('keepRel.externalBody')}</p>
        <p className="select-text break-all rounded-lg bg-shade px-3 py-2 text-[13px]" data-keep-path="">{v.path}</p>
        {v.still && <p className="text-accent" role="status">{t('keepRel.still')}</p>}
      </div>
    );
    footer = <>{closeBtn}<Btn onClick={() => { revealInFolder(v.path).catch(console.error); }}>{t('keepRel.reveal')}</Btn>
      <Btn tone="accent" data-keep-recheck="" onClick={() => void recheck(v.path)}>{t('keepRel.recheck')}</Btn></>;
  } else if (v.k === 'stale') {
    body = <><p className="font-medium">{t('keepRel.staleTitle')}</p><p className="text-mute">{v.why === 'token' ? t('keepRel.noToken') : t('keepRel.staleBody', { why: v.why })}</p></>;
    footer = <>{closeBtn}<Btn tone="accent" onClick={() => void check()}>{t('keepRel.again')}</Btn></>;
  } else if (v.k === 'trashFail') {
    body = <><p className="font-medium">{t('keepRel.trashFailTitle')}</p><p className="text-mute">{t('keepRel.trashFailBody', { err: v.err })}</p></>;
    footer = <>{closeBtn}
      <Btn onClick={() => { if (switchToManual(record.id, deps)) show({ k: 'external', path: v.path, still: false }); }}>{t('keepRel.manual')}</Btn>
      <Btn tone="accent" onClick={() => void check()}>{t('keepRel.retry')}</Btn></>;
  } else if (v.k === 'fail') {
    body = (
      <>
        <p className="font-medium">{t('keepRel.failTitle')}</p>
        <p className="text-mute">{t('keepRel.failBody', { err: v.err })}</p>
        {v.err.startsWith('visual') && <p>{t('keepRel.failVisual')}</p>}
        {v.lines.length > 0 && <><p>{t('keepRel.failLines')}</p><ul className="ml-4 list-disc text-mute">{v.lines.map((l, i) => <li key={i}>{l}</li>)}</ul></>}
      </>
    );
    footer = <>{closeBtn}<Btn tone="accent" onClick={() => void check()}>{t('keepRel.retry')}</Btn></>;
  }
  return <ModalShell title={`${t('keepRel.title' as DictKey)} · ${record.displayName}`} onClose={() => { ctl.current?.abort(); onClose(); }} footer={footer}>{body}</ModalShell>;
};

export default KeepReleaseDialog;
