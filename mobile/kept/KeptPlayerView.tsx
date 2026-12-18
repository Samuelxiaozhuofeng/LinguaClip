// 手机「标记回听」单条回听（docs/keep-audio.md §8）：本句、前后句（只在清单里真的相邻且有原声时）、盲听 / 显示字幕、重复、变速、
// 懂了 / 还没懂、标记 / 取消标记（只在覆盖行内）、上一条 / 下一条、返回。改动写成本机操作（乐观生效），下次同步回传电脑。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../utils/i18n';
import { getSyncDeviceId } from '../../utils/syncConfig';
import { notifySyncDirty } from '../../utils/syncMeta';
import { keepPhoneStore } from '../../utils/keepPhoneStore';
import { recordKeepOp, type PhoneKeepEntry } from '../../utils/keepPhoneActions';
import type { KeepOpFields, KeepOpKind, KeepSyncLine } from '../../utils/keepSyncCodec';
import { segOfLine } from '../../utils/keepAudioPure';
import { keptAudioPath } from '../platform/desktop';
import { Header, btnPrimary, btnSoft } from '../ui';
import { KeptAudio, useKeptPlayer } from './useKeptPlayer';

const SPEEDS = [0.75, 1, 1.25] as const;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export const KeptPlayerView: React.FC<{ entry: PhoneKeepEntry; okFiles: Set<string>; onBack: () => void }> = ({ entry, okFiles, onBack }) => {
  const t = useT();
  const { item } = entry;
  const [i, setI] = useState(0);
  const [blind, setBlind] = useState(false);
  const [pathFail, setPathFail] = useState(false);
  const player = useKeptPlayer(item.title);
  const mark = entry.replay[Math.min(i, entry.replay.length - 1)];
  const line = useMemo(() => mark ? item.lines.find(l => Math.abs(l.start - mark.start) <= 0.02 && norm(l.text) === norm(mark.text)) ?? null : null, [item, mark]);
  const near = (d: number) => (line?.idx !== undefined ? item.lines.find(l => l.idx === line.idx! + d) ?? null : null);
  const prev = near(-1), next = near(1);
  const marked = (l: KeepSyncLine) => entry.marks.find(m => Math.abs(m.start - l.start) <= 0.02);
  const visited = useRef(new Set<string>());

  const op = async (kind: KeepOpKind, markId: string, fields?: KeepOpFields) => {
    await recordKeepOp(keepPhoneStore, getSyncDeviceId(), { from: entry.from, target: entry.target, item, kind, markId, fields });
    notifySyncDirty();
  };
  const playLine = async (l: KeepSyncLine) => {
    if (!okFiles.has(l.file)) return;
    const seg = segOfLine(item.segs, l);
    if (!seg) return;
    let path: string;
    try { path = await keptAudioPath(l.file); } catch (e) { console.error('[kept] path failed', e); setPathFail(true); return; }
    setPathFail(false);
    player.play(path, l.start - seg.from, l.end - seg.from);
  };

  useEffect(() => {
    if (!mark || !line) return;
    void playLine(line);
    if (!mark.visitedAt && !visited.current.has(mark.id)) {
      visited.current.add(mark.id);
      void op('visit', mark.id, { visitedAt: Date.now() });
    }
    return () => player.stop();
  }, [mark?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!mark || !line) {
    return <div className="flex-1 flex flex-col"><Header title={item.title} onBack={onBack} /></div>;
  }
  const offline = okFiles.has(line.file);
  const ctx = (l: KeepSyncLine | null, label: string) => l && (
    <div className="flex items-start gap-2 text-[14px] text-mute">
      <button type="button" className="shrink-0 min-h-[36px] px-3 rounded-[10px] bg-shade text-ink text-[13px] disabled:opacity-40" disabled={!okFiles.has(l.file)} onClick={() => void playLine(l)}>{label}</button>
      <p className={`flex-1 leading-relaxed pt-1.5 ${blind ? 'blur-sm select-none' : ''}`}>{l.text}</p>
      {!marked(l) && <button type="button" className="shrink-0 text-[12px] underline underline-offset-4 pt-2" onClick={() => void op('add', l.start.toFixed(2), { start: l.start, end: l.end, text: l.text })}>{t('keepSync.mark')}</button>}
    </div>
  );

  return (
    <div className="flex-1 flex flex-col pb-[calc(16px+env(safe-area-inset-bottom))]" data-testid="kept-player">
      <Header title={item.title} onBack={onBack} />
      <KeptAudio player={player} />
      <p className="px-5 text-[12px] text-mute tabular-nums">{t('keepSync.of', { i: i + 1, n: entry.replay.length })}</p>
      <div className="flex-1 px-5 pt-4 flex flex-col gap-4">
        {!offline && <p role="status" className="text-[13px] text-accent leading-relaxed">{t('keepSync.notOffline')}</p>}
        {(player.error || pathFail) && <p role="alert" className="text-[13px] text-accent">{t('keepSync.playFail')}</p>}
        {ctx(prev, t('keepSync.prevLine'))}
        <button type="button" className="text-left" disabled={!offline} onClick={() => void playLine(line)}>
          <p className={`text-[20px] leading-relaxed text-ink ${blind ? 'blur-md select-none' : ''}`} data-testid="kept-line">{line.text}</p>
        </button>
        {ctx(next, t('keepSync.nextLine'))}
      </div>
      <div className="px-5 flex flex-col gap-3">
        <div className="flex flex-wrap gap-2 items-center">
          <button type="button" className={btnSoft} aria-pressed={blind} onClick={() => setBlind(b => !b)}>{blind ? t('keepSync.showText') : t('keepSync.blind')}</button>
          <button type="button" className={btnSoft} disabled={!offline} onClick={() => void playLine(line)}>{t('keepSync.replay')}</button>
          {SPEEDS.map(s => (
            <button key={s} type="button" aria-pressed={player.rate === s} onClick={() => player.setRate(s)}
              className={`min-h-[44px] px-3 rounded-[10px] text-sm tabular-nums ${player.rate === s ? 'bg-ink text-inverse' : 'bg-shade text-ink'}`}>{s}×</button>
          ))}
        </div>
        <div className="flex gap-2">
          {mark.understood
            ? <button type="button" className={`${btnSoft} flex-1`} onClick={() => void op('ununderstood', mark.id)}>{t('keepSync.gotUndo')}</button>
            : <button type="button" className={`${btnPrimary} flex-1`} onClick={() => void op('understood', mark.id, { understood: blind ? 'blind' : 'text', understoodAt: Date.now() })}>{t('keepSync.got')}</button>}
          <button type="button" className={btnSoft} onClick={() => void op('remove', mark.id)}>{t('keepSync.unmark')}</button>
        </div>
        <div className="flex gap-2">
          <button type="button" className={`${btnSoft} flex-1`} disabled={i === 0} onClick={() => setI(x => Math.max(0, x - 1))}>{t('keepSync.prev')}</button>
          <button type="button" className={`${btnSoft} flex-1`} disabled={i >= entry.replay.length - 1} onClick={() => setI(x => Math.min(entry.replay.length - 1, x + 1))}>{t('keepSync.next')}</button>
          <button type="button" className={`${btnSoft} flex-1`} onClick={onBack}>{t('keepSync.back')}</button>
        </div>
      </div>
    </div>
  );
};
