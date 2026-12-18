// 「保留原声，释放空间」单集对话框与批量面板共用的展示件（docs/keep-audio.md §6）：弹层外壳、预检明细（文件、范围、体积、
// 所有权、不能再用的能力、废纸篓提醒、阻塞原因与需核实名单）、逐条试听（只用片段 Source 播放，不碰原片）。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square, X } from 'lucide-react';
import { Btn, Card } from './ui';
import { useT, type DictKey } from '../utils/i18n';
import { keptAudioPath, videoSrcFromPath } from '../utils/desktop';
import { lostCardLines, needCheckLines, type KeepPreflight } from '../utils/keepAudioPreflight';
import { segOfLine, type KeepAudioRow } from '../utils/keepAudioPure';

export const fmtBytes = (b: number | null | undefined) => {
  if (b === null || b === undefined || !Number.isFinite(b)) return '—';
  const mb = b / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : mb >= 10 ? `${Math.round(mb)} MB` : `${Math.max(0.1, mb).toFixed(1)} MB`;
};
const fmtSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export const ModalShell: React.FC<{ title: string; onClose: () => void; wide?: boolean; children: React.ReactNode; footer?: React.ReactNode }> = ({ title, onClose, wide, children, footer }) => {
  const t = useT();
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close.current(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return (
    <div className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card role="dialog" aria-modal="true" aria-label={title} data-keep-release=""
        className={`w-full ${wide ? 'max-w-[760px]' : 'max-w-[560px]'} max-h-[90vh] flex flex-col !p-0`} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between gap-3 px-5 pt-4 pb-3 border-b border-line">
          <h2 className="text-[17px] font-semibold text-ink">{title}</h2>
          <Btn square size="sm" flat onClick={onClose} aria-label={t('keepRel.close')}><X size={16} /></Btn>
        </div>
        <div className="px-5 py-4 overflow-y-auto text-sm text-ink space-y-3">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-line flex flex-wrap items-center justify-end gap-2">{footer}</div>}
      </Card>
    </div>
  );
};

const Row: React.FC<{ k: string; children: React.ReactNode }> = ({ k, children }) => (
  <div className="grid grid-cols-[88px_1fr] gap-3"><dt className="text-mute">{k}</dt><dd className="min-w-0 break-all">{children}</dd></div>
);

export const BlockerList: React.FC<{ pf: KeepPreflight }> = ({ pf }) => {
  const t = useT();
  if (!pf.blockers.length) return null;
  return (
    <div className="rounded-xl border border-accent/40 bg-accent-soft px-3.5 py-3 space-y-1.5" data-keep-blockers="">
      <p className="font-medium text-accent">{t('keepRel.blocked')}</p>
      {pf.blockers.map(b => (
        <div key={b.code} data-block={b.code}>
          <p>{t(`keepRel.block_${b.code}` as DictKey, { detail: b.detail ?? '' })}</p>
          {b.code === 'needCheck' && (
            <ul className="mt-1 ml-4 list-disc text-mute">
              {needCheckLines(pf).map((line, i) => <li key={pf.needCheck[i].markId}>{line}</li>)}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
};

/** 移走原片后会没有原声的卡，逐张「原时间 「卡片文字」」；给了 onAck = 带一个「我知道」勾选（没勾不让继续）。 */
export const LostCardList: React.FC<{ pf: Pick<KeepPreflight, 'lostCards'>; ack?: boolean; onAck?: (v: boolean) => void }> = ({ pf, ack, onAck }) => {
  const t = useT();
  if (!pf.lostCards.length) return null;
  return (
    <div className="rounded-xl border border-line bg-shade/60 px-3.5 py-3 space-y-1.5" data-keep-lostcards="">
      <p>{t('keepRel.lostCardsTitle', { n: pf.lostCards.length })}</p>
      <ul className="ml-4 list-disc text-mute break-all max-h-[160px] overflow-y-auto">
        {lostCardLines(pf).map((line, i) => <li key={i}>{line}</li>)}
      </ul>
      {onAck && (
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={!!ack} onChange={e => onAck(e.target.checked)} className="accent-[var(--accent)]" data-keep-lostack="" />
          <span>{t('keepRel.lostCardsAck')}</span>
        </label>
      )}
    </div>
  );
};

export const PreflightFacts: React.FC<{ pf: KeepPreflight }> = ({ pf }) => {
  const t = useT();
  const s = pf.plan?.stats;
  const focus = pf.plan?.lines.filter(l => l.roles.includes('focus')).length ?? 0;
  return (
    <>
      <dl className="space-y-1.5">
        <Row k={t('keepRel.file')}>{pf.name}</Row>
        <Row k={t('keepRel.path')}><span className="select-text text-mute" data-keep-path="">{pf.path ?? '—'}</span></Row>
        <Row k={t('keepRel.size')}>{fmtBytes(pf.bytes)}</Row>
        {pf.plan && <Row k={t('keepRel.scope')}>{t('keepRel.scopeLine', { marks: pf.marks, cards: pf.extraCards, covered: pf.covered })}</Row>}
        {pf.plan && <Row k={t('keepRel.estimate')}>{t('keepRel.estimateLine', { bytes: fmtBytes(pf.newBytes), reused: pf.reusedSegs ? t('keepRel.reused', { n: pf.reusedSegs }) : '' })}</Row>}
        {pf.plan && (
          <Row k={t('keepRel.visual')}>{pf.visualMode === 'none' ? t('keepRel.visualNone') : t('keepRel.visualLine', { mode: t(`keepVisual.${pf.visualMode}`), bytes: fmtBytes(pf.visualBytes) })}</Row>
        )}
        {pf.plan && pf.saving !== null && (
          <Row k={t('keepRel.saving')}>{t(pf.owner.kind === 'app' ? 'keepRel.savingApp' : 'keepRel.savingExternal', { bytes: fmtBytes(pf.saving) })}</Row>
        )}
        {s && (
          <Row k={t('keepRel.stats')}><span className="text-mute text-xs">{t('keepRel.statsLine', {
            edge: s.edgeMarks, overlap: s.overlapPairs, straddle: s.straddle, dup: s.dupStart, focus,
            understood: s.understood, noCard: s.markNoCard, cardOnly: s.cardOnly,
          })}</span></Row>
        )}
      </dl>
      <p className="text-[13px]" data-keep-owner={pf.owner.kind}>
        {pf.owner.kind === 'app'
          ? t('keepRel.ownerApp', { by: t(`keepRel.by_${pf.owner.by}` as DictKey) })
          : t('keepRel.ownerExternal', { why: t(`keepRel.owner_${pf.owner.why}` as DictKey) })}
      </p>
      <p className="text-[13px] text-mute">{t('keepRel.lose')}</p>
      {pf.owner.kind === 'app' && <p className="text-[13px] text-mute">{t('keepRel.trashNote')}</p>}
    </>
  );
};

/** 只用片段播放一句：<audio> 指向片段文件，从句首放到句尾停；换句 / 卸载先停旧声音。 */
export function useKeptPlayer() {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const stop = useCallback(() => {
    const a = audio.current;
    if (a) { a.pause(); a.ontimeupdate = null; a.onended = null; }
    setPlaying(null);
  }, []);
  useEffect(() => () => { audio.current?.pause(); }, []);
  const play = useCallback(async (key: string, file: string, offset: number, start: number, end: number) => {
    stop();
    const a = audio.current ??= new Audio();
    a.src = videoSrcFromPath(await keptAudioPath(file));
    const from = Math.max(0, start - offset), to = end - offset;
    await new Promise<void>(res => { if (a.readyState >= 1) res(); else a.onloadedmetadata = () => res(); });
    a.currentTime = from;
    a.ontimeupdate = () => { if (a.currentTime >= to) stop(); };
    a.onended = stop;
    setPlaying(key);
    await a.play().catch(() => stop());
  }, [stop]);
  return { play, stop, playing };
}

export const KeptLineList: React.FC<{ row: KeepAudioRow; max?: number }> = ({ row, max = 200 }) => {
  const t = useT();
  const p = useKeptPlayer();
  const lines = row.lines.filter(l => !l.lost).slice(0, max);
  return (
    <ul className="rounded-xl border border-line divide-y divide-line max-h-[260px] overflow-y-auto" data-kept-lines="">
      {lines.map(l => {
        const seg = segOfLine(row.segs, l);
        const key = `${l.start}`;
        const on = p.playing === key;
        return (
          <li key={key} className="flex items-center gap-2.5 px-3 py-1.5">
            <Btn square size="sm" flat aria-label={on ? t('keepRel.stop') : t('keepRel.playAria', { text: l.text })} title={on ? t('keepRel.stop') : t('keepRel.play')}
              disabled={!seg} onClick={() => { if (on) p.stop(); else if (seg) void p.play(key, seg.file, seg.from, l.start, l.end); }}>
              {on ? <Square size={13} /> : <Play size={13} />}
            </Btn>
            <span className="w-11 shrink-0 text-xs text-mute tabular-nums">{fmtSec(l.start)}</span>
            <span className="min-w-0 truncate">{l.text}</span>
          </li>
        );
      })}
    </ul>
  );
};
