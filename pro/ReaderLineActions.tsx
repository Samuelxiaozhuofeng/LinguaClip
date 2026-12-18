// 读字幕释义卡 / 词组浮卡底部的「这句」操作：收藏句 ｜ 回看这句 ｜ ···（听这句、这句中文、简化、接着问、纠正字幕）。
import React, { useState } from 'react';
import { AudioLines, Clapperboard, MoreHorizontal, Star, Volume2 } from 'lucide-react';
import type { Subtitle } from '../types';
import { useT } from '../utils/i18n';

export interface ReaderLineActionsProps {
  line: Subtitle;
  saved: boolean;
  onSave: (line: Subtitle) => void;
  onView?: (line: Subtitle) => void; // no picture (text article / audio missing): no "replay"
  onListen: (line: Subtitle) => void;
  // Original file gone (docs/keep-audio.md §5): this line's sound is its kept original ('orig') or a synthetic voice ('synth'),
  // shown as its own labelled button. Unset = the usual「听这句」under ···.
  listenKind?: 'orig' | 'synth';
  transOpen?: boolean | null; // null / undefined: this line can't be translated (no AI, nothing cached)
  onTrans?: (line: Subtitle) => void;
  simplifyOpen?: boolean;
  onSimplify?: (line: Subtitle) => void;
  onAskTutor?: () => void;
  onEditLine?: (line: Subtitle) => void;
  onLeave: () => void; // the card closes for actions that open something else (replay, tutor, edit)
}

const btn = 'h-8 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[13px] text-ink hover:bg-shade transition-colors whitespace-nowrap';
const chip = 'h-7 px-2.5 rounded-full border border-line bg-paper text-[12.5px] text-ink hover:bg-shade transition-colors whitespace-nowrap';

const ReaderLineActions: React.FC<ReaderLineActionsProps> = ({
  line, saved, onSave, onView, onListen, listenKind, transOpen, onTrans, simplifyOpen, onSimplify, onAskTutor, onEditLine, onLeave,
}) => {
  const t = useT();
  const [more, setMore] = useState(false);
  const leaveWith = (fn: () => void) => { onLeave(); fn(); };
  return (
    <div data-line-actions className="flex flex-col gap-2">
      <div className="flex items-center gap-0.5">
        <button type="button" aria-pressed={saved} onClick={e => { e.currentTarget.blur(); onSave(line); }}
          className={`${btn} ${saved ? '!text-accent' : ''}`}>
          <Star size={15} fill={saved ? 'currentColor' : 'none'} />{t(saved ? 'reader.savedLine' : 'reader.saveLine')}
        </button>
        {onView && (
          <button type="button" onClick={() => leaveWith(() => onView(line))} className={btn}>
            <Clapperboard size={15} />{t('reader.replayLine')}
          </button>
        )}
        {listenKind && (
          <button type="button" data-listen-kind={listenKind} onClick={e => { e.currentTarget.blur(); onListen(line); }}
            aria-label={t(listenKind === 'orig' ? 'reader.listenOrigAria' : 'reader.listenSynthAria')} title={t(listenKind === 'orig' ? 'reader.listenOrigAria' : 'reader.listenSynthAria')}
            className={`${btn} ${listenKind === 'synth' ? 'border border-dashed border-line text-mute' : ''}`}>
            {listenKind === 'orig' ? <Volume2 size={15} /> : <AudioLines size={15} />}{t(listenKind === 'orig' ? 'reader.listenOrig' : 'reader.listenSynth')}
          </button>
        )}
        <button type="button" aria-expanded={more} onClick={e => { e.currentTarget.blur(); setMore(m => !m); }}
          title={t('reader.lineMoreShort')} aria-label={t('reader.lineMoreShort')}
          className={`${btn} ml-auto ${more ? '!bg-shade' : ''}`}>
          <MoreHorizontal size={16} />
        </button>
      </div>
      {more && (
        <div className="flex flex-wrap gap-1.5 px-1 pb-0.5">
          {!listenKind && <button type="button" className={chip} onClick={() => onListen(line)}>{t('reader.listenLine')}</button>}
          {transOpen != null && onTrans && (
            <button type="button" className={chip} aria-pressed={transOpen} onClick={() => onTrans(line)}>{t(transOpen ? 'reader.lineTransHide' : 'reader.lineTrans')}</button>
          )}
          {onSimplify && <button type="button" className={chip} aria-pressed={!!simplifyOpen} onClick={() => onSimplify(line)}>{t(simplifyOpen ? 'simplify.hide' : 'simplify.btn')}</button>}
          {onAskTutor && <button type="button" className={chip} onClick={() => leaveWith(onAskTutor)}>{t('tutor.askBtn')}</button>}
          {onEditLine && <button type="button" className={chip} onClick={() => leaveWith(() => onEditLine(line))}>{t('subEdit.btn')}</button>}
        </div>
      )}
    </div>
  );
};

export default ReaderLineActions;
