// 「轮到你说」浮层的三块面板（docs/sentence-mining.md「作答」）：开题 / 准备与录音、对照与自评、一轮小结。
// 只渲染，状态在 hooks/useTurnSession.ts；按钮用 ui.tsx 原语，不打分、不画红叉。
import React from 'react';
import { ArrowRight, Eye, Keyboard, Lightbulb, Play, RefreshCw, RotateCcw, SkipForward, Square, X } from 'lucide-react';
import { Btn } from './ui';
import { MicIcon } from './MicIcon';
import { useT, type DictKey } from '../utils/i18n';
import type { PlanLine, ReplyTurn } from '../utils/speakDrill/turnPlan';
import type { TurnSession } from '../hooks/useTurnSession';

const lineText = (lines: PlanLine[], idx: number[] | null) => (idx ?? []).map(i => lines[i]?.text ?? '').join(' ');
const intentKey = (it: ReplyTurn): DictKey => `turn.intent.${it.intent ?? 'other'}` as DictKey;
export const shortKey = (it: ReplyTurn): DictKey => (it.mode === 'free' ? 'turn.short.free' : `turn.short.${it.intent ?? 'other'}` as DictKey);

// The original line with the expression marked (text only).
const Marked: React.FC<{ text: string; at: number; len: number }> = ({ text, at, len }) => (
  <>{text.slice(0, at)}<mark className="bg-accent-soft text-accent-ink rounded px-0.5">{text.slice(at, at + len)}</mark>{text.slice(at + len)}</>
);

export const TurnAsk: React.FC<{ s: TurnSession; lines: PlanLine[]; trans?: (line: number) => string | null; sound: boolean }> = ({ s, lines, trans, sound }) => {
  const t = useT();
  const it = s.item!;
  const clip = sound ? it.clip : null;
  const q = lineText(lines, it.question);
  const qTrans = it.question && trans ? it.question.map(i => trans(i) ?? '').join(' ').trim() : '';
  const rec = s.rec;
  const busy = rec.recording || rec.starting;
  const target = it.target;
  const noteKey: Record<string, DictKey> = { denied: 'turn.micDenied', notfound: 'turn.micNone', unsupported: 'turn.micNone', busy: 'turn.micBusy', failed: 'turn.micFailed', silent: 'turn.notHeard', empty: 'turn.notHeard' };
  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-xl font-semibold leading-tight">{t(it.mode === 'reply' ? 'turn.headReply' : it.mode === 'free' ? 'turn.headFree' : 'turn.headSituation')}</h2>
        <p className="mt-1 text-sm text-mute">{it.mode === 'free' ? t('turn.freeNote') : t(intentKey(it))}</p>
      </div>
      {it.question && (
        <section className="flex flex-col gap-2">
          {clip && (
            <div className="flex flex-wrap gap-2">
              <Btn size="sm" onClick={s.playQuestion} disabled={busy}><Play size={13} /> {t('turn.replayQuestion')}</Btn>
              {!s.showQuestion && <Btn size="sm" flat onClick={s.revealQuestion}><Eye size={13} /> {t('turn.showQuestion')}</Btn>}
            </div>
          )}
          {!clip && <p className="text-xs text-mute">{t('turn.noSound')}</p>}
          {(s.showQuestion || !clip) && <p className="font-serif text-[18px] leading-snug">{q}</p>}
          {(s.showQuestion || !clip) && qTrans && (s.attempt.sawTranslation
            ? <p className="text-sm text-mute">{qTrans}</p>
            : <button type="button" onClick={s.sawTranslation} className="self-start text-xs text-mute hover:text-ink underline underline-offset-2">{t('turn.showTrans')}</button>)}
        </section>
      )}
      {target && (
        <section className="rounded-xl bg-shade px-3.5 py-2.5 text-sm">
          <span className="text-mute">{t('turn.borrow')}</span>
          {target.meaning ? <span className="font-semibold">{target.meaning}</span> : <span className="font-serif font-semibold">{target.text}</span>}
          {s.attempt.hintLevel > 0 && (
            <p className="mt-1.5 font-serif text-[16px] text-ink">{s.hints.slice(0, s.attempt.hintLevel).join('　→　')}</p>
          )}
        </section>
      )}
      {s.note && <p role="status" className="text-sm text-mute">{t(noteKey[s.note] ?? 'turn.micFailed')}</p>}
      {busy ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-end gap-[3px] h-8" aria-hidden>
            {rec.liveLevels.map((v, i) => <span key={i} className="w-1.5 rounded-full bg-accent" style={{ height: `${Math.max(8, Math.min(100, v * 600))}%` }} />)}
          </div>
          <p className="text-xs text-mute">{rec.silenceLeftSec !== null ? t('turn.silenceLeft', { n: Math.ceil(rec.silenceLeftSec) }) : t('turn.recording')}</p>
          <div className="flex flex-wrap gap-2">
            <Btn tone="accent" autoFocus onClick={s.speak} disabled={!rec.recording}><Square size={14} fill="currentColor" /> {t('turn.stop')}</Btn>
            <Btn flat onClick={s.cancelRec}>{t('turn.cancelRec')}</Btn>
          </div>
        </div>
      ) : s.typing ? (
        <div className="flex flex-col gap-2">
          <textarea autoFocus rows={3} maxLength={600} value={s.draft} onChange={e => s.setDraft(e.target.value)} placeholder={t('turn.typePlaceholder')} aria-label={t('turn.yourAnswer')}
            className="flat w-full px-3 py-2 text-[15px] text-ink placeholder:text-mute focus:border-accent resize-none" />
          <div className="flex flex-wrap gap-2">
            <Btn tone="accent" onClick={s.submitText} disabled={!s.draft.trim()}>{t('turn.submit')}</Btn>
            <Btn flat onClick={() => s.setTyping(false)}><MicIcon size={14} /> {t('turn.toMic')}</Btn>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Btn tone="accent" autoFocus onClick={s.speak}><MicIcon size={15} /> {t('turn.speak')}</Btn>
          <Btn onClick={() => s.setTyping(true)}><Keyboard size={15} /> {t('turn.type')}</Btn>
        </div>
      )}
      {!busy && (
        <div className="flex flex-wrap gap-1.5 -ml-2">
          {target && s.attempt.hintLevel < s.hints.length && (
            <Btn size="sm" flat onClick={s.hint}><Lightbulb size={13} /> {t(s.attempt.hintLevel ? 'turn.hintMore' : 'turn.hint')}</Btn>
          )}
          <Btn size="sm" flat onClick={s.silent}><Eye size={13} /> {t('turn.silent')}</Btn>
          <Btn size="sm" flat onClick={s.skip}><SkipForward size={13} /> {t('turn.skip')}</Btn>
        </div>
      )}
    </div>
  );
};

export const TurnCheck: React.FC<{ s: TurnSession; lines: PlanLine[]; sound: boolean; last: boolean; extra?: React.ReactNode }> = ({ s, lines, sound, last, extra }) => {
  const t = useT();
  const it = s.item!;
  const a = s.attempt;
  const said = a.way === 'spoken' || a.way === 'typed';
  const target = it.target;
  const orig = it.original != null ? lines[it.original]?.text ?? '' : '';
  const rates: [Parameters<TurnSession['rate']>[0], DictKey, boolean][] = [
    ['used', 'turn.used', a.targetUse === 'used' && a.evidence === 'user'],
    ['alternative', 'turn.alternative', a.targetUse === 'alternative'],
    ['again', 'turn.again', a.again],
  ];
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-xl font-semibold leading-tight">{t(said ? 'turn.checkSaid' : 'turn.checkRef')}</h2>
      {a.way === 'spoken' && (
        <section className="flex flex-col gap-1.5">
          <div className="flex flex-wrap gap-2">
            <Btn tone="accent" autoFocus onClick={() => s.playDialog()}><Play size={14} fill="currentColor" /> {t('turn.dialog')}</Btn>
            <Btn onClick={s.playMine}>{t('turn.mine')}</Btn>
          </div>
          {sound && it.clip && <p className="text-xs text-mute">{t('turn.dialogNote')}</p>}
          {s.heard && <p className="text-sm text-ink">{t('turn.heard', { text: s.heard })}{a.evidence === 'asr' && <span className="ml-2 text-xs text-accent-ink bg-accent-soft rounded-full px-2 py-0.5">{t('turn.heardTarget')}</span>}</p>}
          {s.heard && <p className="text-[11px] text-mute">{t('turn.asrNote')}</p>}
        </section>
      )}
      {a.way === 'typed' && (
        <section><p className="text-xs text-mute">{t('turn.yourAnswer')}</p><p className="font-serif text-[17px] leading-snug whitespace-pre-wrap">{s.draft.trim()}</p></section>
      )}
      {target && orig && (
        <section className="flex flex-col gap-1">
          <div className="flex items-center gap-2"><p className="text-xs text-mute flex-1">{t('turn.original')}</p>
            {sound && it.originalSeen && <Btn size="sm" flat onClick={s.playOriginal}><Play size={12} /> {t('turn.playOriginal')}</Btn>}</div>
          <p className="font-serif text-[17px] leading-snug"><Marked text={orig} at={target.at} len={target.text.length} /></p>
          {target.meaning && <p className="text-xs text-mute">{target.base} · {target.meaning}</p>}
        </section>
      )}
      {it.answer && !(target && orig && it.answer.length === 1 && it.answer[0] === it.original) && ( // the reply is the original line: shown once
        <section className="flex flex-col gap-1">
          <div className="flex items-center gap-2"><p className="text-xs text-mute flex-1">{t('turn.answer')}</p>
            {sound && s.canPlay(it, 'answer') && <Btn size="sm" flat onClick={s.playAnswer}><Play size={12} /> {t('turn.playAnswer')}</Btn>}</div>
          <p className="font-serif text-[16px] leading-snug text-ink/90">{lineText(lines, it.answer)}</p>
        </section>
      )}
      {target && said && (
        <section className="flex flex-col gap-1.5">
          <p className="text-xs text-mute">{t('turn.howUsed')}</p>
          <div className="flex flex-wrap gap-1.5">
            {rates.map(([r, k, on]) => <Btn key={r} size="sm" tone={on ? 'accent-soft' : 'white'} aria-pressed={on} onClick={() => s.rate(r)}>{t(k)}</Btn>)}
            {extra}
          </div>
        </section>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Btn flat onClick={s.retry}><RotateCcw size={14} /> {t('turn.retry')}</Btn>
        <span className="flex-1" />
        <Btn tone={a.way === 'spoken' ? 'white' : 'accent'} autoFocus={a.way !== 'spoken'} onClick={last ? s.wrapUp : s.next}>
          {t(last ? 'turn.finish' : 'turn.next')} <ArrowRight size={14} />
        </Btn>
      </div>
    </div>
  );
};

export const TurnDone: React.FC<{
  s: TurnSession; items: ReplyTurn[]; sound: boolean; soundFor?: (it: ReplyTurn) => boolean;
  backLabel: DictKey; onClose: () => void; onMore?: () => void; allDone: boolean;
}> = ({ s, items, sound, soundFor, backLabel, onClose, onMore, allDone }) => {
  const t = useT();
  const last = new Map(s.log.map(a => [a.occurrenceId, a]));
  const answered = items.filter(it => (last.get(it.occurrenceId)?.way ?? 'skipped') !== 'skipped').length;
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-xl font-semibold leading-tight">{answered ? t('turn.doneHead', { n: answered, total: items.length }) : t('turn.doneEmpty')}</h2>
      <ul className="flex flex-col gap-2">
        {items.map(it => (
          <li key={it.occurrenceId} className="flex items-center gap-3 text-sm">
            <span className="flex-1 min-w-0 truncate"><span className="text-mute">{t(shortKey(it))}</span>{it.target && <span className="ml-2 font-serif">{it.target.base}</span>}</span>
            {s.hasTake(it) && <Btn size="sm" onClick={() => s.playDialog(it)}><Play size={12} fill="currentColor" /> {t((soundFor ? soundFor(it) : sound && it.clip) ? 'turn.dialog' : 'turn.mine')}</Btn>}
          </li>
        ))}
      </ul>
      {allDone && <p role="status" className="text-sm text-mute">{t('turn.allDone')}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onMore && <Btn flat onClick={onMore}><RefreshCw size={14} /> {t('turn.more')}</Btn>}
        <Btn tone="accent" autoFocus onClick={onClose}><X size={14} /> {t(backLabel)}</Btn>
      </div>
    </div>
  );
};
