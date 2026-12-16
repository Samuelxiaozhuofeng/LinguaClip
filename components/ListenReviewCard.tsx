// 复习「听辨」卡面（docs/relisten.md 第三期 3b）：正面不显示文字，整句 + 每个重点片段各一个声音块（灰块按字数示意长度，点了单独再放）、
// 再听 · 速度；「没听出来」/「听出来了」→ 翻面显示原文、片段朱红底，可改选 → 「下一张」。逻辑在 hooks/useListenCard.ts。
import React from 'react';
import { RotateCcw } from 'lucide-react';
import { Btn, Seg } from './ui';
import { useT } from '../utils/i18n';
import { keyLabel } from '../utils/shortcuts';
import type { ReviewCard } from '../utils/review';
import { barHeights, highlightParts } from '../utils/listenFocusUi';
import { LISTEN_REVIEW_RATES, type useListenCard } from '../hooks/useListenCard';
import { blurAfterMouse } from '../utils/markHelperPanel';

const Kbd: React.FC<{ id: string }> = ({ id }) => <span className="text-[11px] opacity-70 font-normal">{keyLabel(id)}</span>;

const SoundBtn: React.FC<{ text: string; label: string; playing: boolean; off: boolean; onPlay: () => void }> = ({ text, label, playing, off, onPlay }) => (
  <button type="button" disabled={off} onClick={e => { e.currentTarget.blur(); onPlay(); }} data-listen-sound
    className={`press min-w-[76px] flex flex-col items-center gap-1.5 rounded-xl px-3 py-2 text-[13px] disabled:cursor-not-allowed ${playing ? 'text-accent' : 'text-mute hover:text-ink hover:bg-shade'}`}>
    <span className="h-12 flex items-center gap-[3px]" aria-hidden="true">
      {barHeights(text).map((h, j) => (
        <i key={j} style={{ height: h }} className={`w-[3px] rounded-full ${off ? 'bg-line' : playing ? 'bg-accent' : 'bg-faint'}`} />
      ))}
    </span>
    <b className={`font-semibold ${playing ? 'text-accent-ink' : ''}`}>{label}</b>
  </button>
);

const ListenReviewCard: React.FC<{
  card: ReviewCard;
  lc: ReturnType<typeof useListenCard>;
  canMaster: boolean;
  onNext: () => void;
  onSkip: () => void;
  onMaster: () => void;
}> = ({ card, lc, canMaster, onNext, onSkip, onMaster }) => {
  const t = useT();
  const n = lc.focus.length;
  const firstBad = lc.playable.findIndex(ok => !ok);
  const gradeBtn = (g: 1 | 3) => (
    <Btn size="lg" tone={lc.choice === g ? 'accent-soft' : 'white'} onClick={() => lc.pick(g)} aria-pressed={lc.choice === g}
      className={`min-w-[150px] ${lc.choice === g ? '!text-accent-ink' : '!bg-page border !border-line hover:!bg-shade'}`}>
      {t(g === 1 ? 'lr.missed' : 'lr.heard')} <Kbd id={g === 1 ? 'review.g1' : 'review.g3'} />
    </Btn>
  );
  return (
    // data-native-keys: a button reached by Tab answers Enter / Space itself (跳过, a sound block, a speed), not the review keys;
    // a button clicked with the mouse lets go of the focus, so Space / Enter stay 看答案 / 下一张 (utils/markHelperPanel.ts).
    <div data-listen-card data-native-keys onClick={blurAfterMouse} className="w-full flex flex-col items-center gap-5">
      {lc.flipped ? (
        <>
          <p data-listen-answer className="font-serif text-[clamp(24px,3vw,34px)] leading-[1.55] max-w-3xl [text-wrap:balance]">
            {highlightParts(card.text, lc.focus).map((p, i) => (p.on
              ? <mark key={i} className="bg-accent-soft text-accent-ink rounded-md px-1 [box-decoration-break:clone]">{p.text}</mark>
              : <React.Fragment key={i}>{p.text}</React.Fragment>))}
          </p>
          {card.ai && <p className="w-full max-w-3xl text-left text-[14px] leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-4 py-2.5">{t('ai.notePrefix')}{card.ai}</p>}
        </>
      ) : (
        <>
          <h3 className="text-2xl font-semibold">{t('lr.ask')}</h3>
          <p className="-mt-3 text-[13px] text-mute">{n === 1 ? t('lr.hintOne') : t('lr.hintMany', { n })}</p>
        </>
      )}

      <div className="flex flex-wrap justify-center items-start gap-2.5">
        <SoundBtn text={card.text} label={t('lr.whole')} playing={lc.playing === 0} off={false} onPlay={() => lc.playOne(0)} />
        {lc.focus.map((f, i) => (
          <SoundBtn key={f.id} text={f.text} label={lc.playable[i] ? t('lr.part', { n: i + 1 }) : t('lr.cantPlayShort')}
            playing={lc.playing === i + 1} off={!lc.playable[i]} onPlay={() => lc.playOne(i + 1)} />
        ))}
      </div>
      <div className="flex items-center gap-2.5">
        <Btn size="sm" onClick={lc.playAll} title={t('lr.replayTitle', { key: keyLabel('review.listenAgain') })}><RotateCcw size={13} /> {t('lr.replay')} <Kbd id="review.listenAgain" /></Btn>
        <Seg size="sm" value={lc.rate} onChange={lc.setRate} options={LISTEN_REVIEW_RATES.map(r => ({ value: r, label: `${r}×`, title: t('lr.rate') }))} />
      </div>
      {firstBad >= 0 && <p className="-mt-2 text-[13px] text-accent-ink">{t('lr.cantPlay', { n: firstBad + 1 })}</p>}

      <div className="flex flex-wrap justify-center gap-2.5 pt-1">
        {gradeBtn(1)}
        {gradeBtn(3)}
        {lc.choice !== null && <Btn size="lg" tone="accent" onClick={onNext} className="min-w-[150px]">{t('lr.next')} <Kbd id="review.suggest" /></Btn>}
      </div>
      <div className="w-full max-w-2xl flex items-center justify-between gap-3 text-xs text-mute">
        <span className="flex items-center gap-1">
          {lc.choice !== null ? t(lc.choice === 1 ? 'lr.pickedAgain' : 'lr.pickedGood')
            : <>{lc.flipped ? <span className="px-2">{t('lr.judgeFirst')}</span> : <Btn size="sm" flat onClick={lc.flip}>{t('lr.show')} <Kbd id="review.flip" /></Btn>}
              <Btn size="sm" flat onClick={onSkip}>{t('session.skip')}</Btn></>}
          {lc.flipped && canMaster && <Btn size="sm" flat onClick={onMaster} title={t('review.masteredTitle')}>{t('review.mastered')} <Kbd id="review.master" /></Btn>}
        </span>
        <span>{t('lr.tapHint')}</span>
      </div>
    </div>
  );
};

export default ListenReviewCard;
