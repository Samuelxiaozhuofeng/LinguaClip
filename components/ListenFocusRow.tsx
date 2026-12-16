// 查词卡底部「把这段加入听辨复习」与这句已记的重点片段（docs/relisten.md 第三期 3b）：点片段放这段、× 去掉，结果和撤销写在下面一行小字里。
// 逻辑在 hooks/useListenFocusRow.ts；回听和看剧的查词卡同一张。AI 生成素材不出现；Anki 录音 / 跟读录音中整行禁用。
import React from 'react';
import { Check, Play, X } from 'lucide-react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { MAX_LOCAL_FOCUS } from '../utils/reviewFocusPure';
import type { Source } from '../utils/clips';
import type { LineRef } from '../utils/review';
import { useListenFocusRow, type FocusNote } from '../hooks/useListenFocusRow';
import type { useClip } from '../hooks/useClip';

const noteKey = (n: FocusNote) => (n.kind === 'say' ? n.key
  : n.kind === 'added' ? 'focus.added' : n.kind === 'resumed' ? 'focus.resumed' : n.last ? 'focus.droppedLast' : 'focus.dropped');

const ListenFocusRow: React.FC<{ clip: ReturnType<typeof useClip>; busy: boolean; source: Source | null; line: LineRef }> = props => {
  const t = useT();
  const r = useListenFocusRow(props);
  if (!r.show) return null;
  const off = r.disabled || r.working;
  const label = r.state === 'in' ? t('focus.in') : r.state === 'resume' ? t('focus.resume') : r.state === 'full' ? t('focus.full', { n: MAX_LOCAL_FOCUS }) : t('focus.add');
  const solid = r.state === 'add' || r.state === 'resume';
  return (
    <div data-listen-focus className="space-y-2" role="group" aria-label={t('focus.add')}>
      <div className="flex items-center justify-end">
        <Btn size="sm" tone={solid ? 'accent' : 'white'} disabled={off || !solid || !r.canAdd} onClick={r.add} className="disabled:opacity-60">
          {r.state === 'in' && <Check size={13} />} {label}
        </Btn>
      </div>
      {r.focus.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-mute mr-1">{t('focus.count', { n: r.focus.length, max: MAX_LOCAL_FOCUS })}</span>
          {r.focus.map(f => (
            <span key={f.id} data-focus-chip className={`inline-flex items-center rounded-lg max-w-full ${r.playing === f.id ? 'bg-accent-soft text-accent-ink' : 'bg-shade text-ink'}`}>
              <button type="button" disabled={off || f.lost || !props.source} onClick={e => { e.currentTarget.blur(); r.play(f); }}
                title={f.lost ? t('focus.lost') : t('focus.play')} className="press inline-flex items-center gap-1 pl-2 pr-1 py-1 text-sm font-serif text-left disabled:opacity-50">
                <Play size={10} fill="currentColor" className="shrink-0" /> <span className={f.lost ? 'line-through' : ''}>{f.text}</span>
              </button>
              <button type="button" disabled={off} onClick={e => { e.currentTarget.blur(); r.drop(f); }} title={t('focus.remove', { text: f.text })} aria-label={t('focus.remove', { text: f.text })}
                className="press px-1.5 py-1 text-mute hover:text-ink disabled:opacity-50"><X size={12} /></button>
            </span>
          ))}
        </div>
      )}
      {r.card?.stopped && !r.note && <p className="text-xs text-mute">{t('focus.stoppedHint')}</p>}
      {r.note && (
        <p data-focus-note role="status" className="text-xs text-mute flex items-center gap-1.5">
          {t(noteKey(r.note))}
          {r.note.kind !== 'say' && (
            <button type="button" disabled={r.working} onClick={e => { e.currentTarget.blur(); r.undo(); }} className="underline underline-offset-2 hover:text-ink">{t('review.undo')}</button>
          )}
        </p>
      )}
    </div>
  );
};

export default ListenFocusRow;
