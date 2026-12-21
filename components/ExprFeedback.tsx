// 写一句的批改反馈 A 版「原句批注」（docs/expr-write.md「反馈」）：先说哪里用对了，一排标签，用户原句为主、AI 指出的片段就地标注，
// 逐条批注（标签 · 原 → 改 · 为什么 · 问 AI），保留原意的最少改写，可选润色 / 值得学，判错了，进阶挑战，追问面板，字幕原句。
// 批注按种类用 图标 + 文字标签 + 语义色（绿用对 / 红必须改 / 橙偏题 / 蓝可选润色 / 紫值得学，index.css 深浅成对令牌）+ 下划线样式区分。
// 首答与再练共用，再练只给反馈（无判错、无原句、无再练入口）；醒目的「再练」放在引出它的那条批注下。
import React from 'react';
import { RotateCcw } from 'lucide-react';
import { PickSuggestions, PickText, type TextMark } from './ExprWritePicks';
import { AskLink, AskPanel } from './ExprAsk';
import { ExprSourceLine } from './ExprSourceLine';
import { useT } from '../utils/i18n';
import { EXPR_MAX_LEVEL, type ExprSource } from '../utils/speakDrill/exprModel';
import type { Grade, Mark, MarkKind, TargetState } from '../utils/exprWrite/grade';

type T = ReturnType<typeof useT>;
type Tone = 'good' | 'bad' | 'warn' | 'polish' | 'learn' | 'soft';
const TONE: Record<Tone, string> = {
  good: 'bg-ok-soft text-ok',
  bad: 'bg-bad-soft text-bad',
  warn: 'bg-warn-soft text-warn',
  polish: 'bg-polish-soft text-polish',
  learn: 'bg-learn-soft text-learn',
  soft: 'border border-line text-mute',
};
const RULE: Record<Tone, string> = {
  good: 'border-ok', bad: 'border-bad', warn: 'border-warn', polish: 'border-polish', learn: 'border-learn', soft: 'border-line',
};
export const Tag: React.FC<{ tone: Tone; children: React.ReactNode }> = ({ tone, children }) => (
  <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${TONE[tone]}`}>{children}</span>
);

// One look per kind on the learner's line: its semantic colour + fill, and an underline style (so it never rests on colour alone).
export const MARK_CLS: Record<MarkKind, string> = {
  good: 'bg-ok-soft text-ok rounded-sm underline decoration-2 decoration-ok underline-offset-4',
  target: 'bg-bad-soft text-bad rounded-sm underline decoration-2 decoration-bad underline-offset-4',
  error: 'bg-bad-soft text-bad rounded-sm underline decoration-wavy decoration-bad underline-offset-4',
  offtopic: 'bg-warn-soft text-warn rounded-sm underline decoration-dashed decoration-warn underline-offset-4',
  polish: 'bg-polish-soft text-polish rounded-sm underline decoration-dotted decoration-polish underline-offset-4',
  learn: 'bg-learn-soft text-learn rounded-sm underline decoration-dotted decoration-learn underline-offset-4',
};
const MARK_TONE: Record<MarkKind, Tone> = { good: 'good', target: 'bad', error: 'bad', offtopic: 'warn', polish: 'polish', learn: 'learn' };
const MARK_LABEL = {
  good: 'ew.markGood', target: 'ew.markTarget', error: 'ew.markError', offtopic: 'ew.markOff', polish: 'ew.markPolish', learn: 'ew.markLearn',
} as const;
const MUST: readonly MarkKind[] = ['target', 'error', 'offtopic'];
export const textMarks = (marks: readonly Mark[]): TextMark[] => marks.filter(m => m.at >= 0 && m.text)
  .map(m => ({ at: m.at, len: m.text.length, cls: MARK_CLS[m.kind], askOnly: MUST.includes(m.kind), kind: m.kind, why: m.why, fix: m.fix }));

const shownTarget = (g: Grade, used: boolean, byUser: boolean): TargetState =>
  !byUser ? g.target : used ? 'ok' : g.target === 'ok' ? 'missing' : g.target;

function headline(t: T, g: Grade, target: TargetState, byUser: boolean): string {
  if (g.praise && !byUser) return g.praise;
  return t(target === 'ok' ? 'ew.praiseOk' : target === 'wrong' ? 'ew.praiseWrong' : 'ew.praiseMissing');
}

// A note: tag · piece → fix · why · 问 AI. The fix (a correct form) can be picked: looked up, kept, asked about; a piece that
// must change is ask-only (never kept as a model), its note's why / fix travel with the question.
const Note: React.FC<{ m: Mark; answer: string; fixed: string; children?: React.ReactNode }> = ({ m, answer, fixed, children }) => {
  const t = useT();
  const must = MUST.includes(m.kind);
  const piece = m.text
    ? <PickText text={m.text} context={answer} marks={[{ at: 0, len: m.text.length, cls: must ? MARK_CLS[m.kind] : '', askOnly: must, why: m.why, fix: m.fix }]} />
    : null;
  return (
    <li className={`pl-3 border-l-[3px] ${RULE[MARK_TONE[m.kind]]}`} data-ew-note={m.kind}>
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={MARK_TONE[m.kind]}>{t(MARK_LABEL[m.kind])}</Tag>
        {(m.text || m.fix) && <b className="font-serif text-[15px] text-ink" data-ew-note-fix>
          {piece}{m.text && m.fix ? <span className="text-mute font-sans"> → </span> : null}
          {m.fix ? <PickText text={m.fix} context={fixed} marks={[{ at: 0, len: m.fix.length, cls: '', why: m.why, fix: m.fix }]} /> : null}
        </b>}
        <AskLink topic={{ text: m.fix || m.text, why: m.why, fix: m.fix }} />
      </div>
      {m.why && <p className="mt-0.5 text-[13px] text-mute leading-relaxed">{m.why}</p>}
      {children}
    </li>
  );
};

export const ExprFeedback: React.FC<{
  grade: Grade; answer: string; target: string; step: number; challenge?: string;
  used: boolean; byUser: boolean; retry?: boolean;
  onFlip?: () => void;
  retryOffer?: { strong: boolean; onRetry: () => void } | null;
  source?: ExprSource | null;
}> = ({ grade: g, answer, target, step, challenge, used, byUser, retry = false, onFlip, retryOffer, source }) => {
  const t = useT();
  const tg = shownTarget(g, used, byUser);
  const must = g.marks.filter(m => MUST.includes(m.kind));
  const nice = g.marks.filter(m => m.kind === 'polish' || m.kind === 'learn');
  const errors = g.marks.filter(m => m.kind === 'error').length;
  // The note that calls for 再练: the target's own note when the target is the problem, else the first real error.
  const targetAt = tg !== 'ok' ? must.findIndex(m => m.kind === 'target') : -1;
  const strongAt = !retryOffer?.strong ? -1
    : targetAt >= 0 ? targetAt : must.findIndex(m => m.kind === 'error' || (m.kind === 'target' && !!m.fix));
  const fixed = g.fixed || answer;
  const strongOffer = retryOffer?.strong ? (
    <button type="button" onClick={retryOffer.onRetry} data-ew-retry-strong
      className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-bad-soft text-bad px-3 py-1 text-xs font-semibold hover:bg-accent hover:text-white">
      <RotateCcw size={12} /> {t('ew.retryStrong')} <kbd className="ml-1 text-[10px] opacity-70">R</kbd>
    </button>
  ) : null;
  return (
    <div className="flex flex-col gap-3 text-left" data-ew-feedback data-ew-target={tg}>
      <div>
        <h3 className="text-[19px] font-semibold tracking-tight text-ink leading-snug" data-ew-headline>{headline(t, g, tg, byUser)}</h3>
        <div className="mt-2 flex flex-wrap items-center gap-1.5" data-ew-tags>
          <Tag tone={tg === 'ok' ? 'good' : 'bad'}>
            <span data-ew-used={tg === 'ok' ? 'yes' : 'no'}>{t(tg === 'ok' ? 'ew.tagTargetOk' : tg === 'wrong' ? 'ew.tagTargetWrong' : 'ew.tagTargetMissing', { t: target })}</span>
          </Tag>
          <Tag tone={g.ok ? 'good' : 'bad'}>{g.ok ? t('ew.tagGrammarOk') : errors > 0 ? t('ew.tagGrammarN', { n: errors }) : t('ew.tagGrammarFix')}</Tag>
          {g.offTopic && <Tag tone="warn">{t('ew.tagOffTopic')}</Tag>}
          {step > 0 && challenge && g.challengeMet !== undefined && (
            <Tag tone={g.challengeMet ? 'good' : 'soft'}><span data-ew-challenge-met={g.challengeMet ? 'yes' : 'no'}>{t(g.challengeMet ? 'ew.challengeMetTag' : 'ew.challengeMissTag')}</span></Tag>
          )}
        </div>
        {g.usedNote && !byUser && <p className="mt-1.5 text-[13px] text-mute leading-relaxed">{g.usedNote}</p>}
        {onFlip && (
          <button type="button" onClick={onFlip} data-ew-flip className="mt-1 text-xs text-mute hover:text-ink underline underline-offset-2">
            {t(tg === 'ok' ? 'ew.flipToNot' : 'ew.flipToUsed')}
          </button>
        )}
      </div>

      <section className="border-t border-line pt-3">
        <div className="flex items-baseline justify-between gap-2">
          <b className="text-xs font-semibold text-mute tracking-wide">{t('ew.mine')}</b>
          <small className="text-[11px] text-mute">{t('ew.pickHint')}</small>
        </div>
        <p className="mt-1 font-serif text-[20px] leading-relaxed text-ink break-words" data-ew-answer>
          <PickText text={answer} marks={textMarks(g.marks)} />
        </p>
        {must.length > 0 && <ul className="mt-2 flex flex-col gap-2.5">
          {must.map((m, k) => <Note key={k} m={m} answer={answer} fixed={fixed}>{k === strongAt ? strongOffer : null}</Note>)}
        </ul>}
        {strongAt < 0 && strongOffer}
      </section>

      {(g.fixed || nice.length > 0 || g.note) && (
        <section className="border-t border-line pt-3">
          {g.fixed && <>
            <div className="flex items-baseline gap-2">
              <b className="text-xs font-semibold text-mute tracking-wide">{t('ew.fixedLabel')}</b>
              <AskLink topic={{ text: g.fixed, why: g.note }} label={t('ew.askWhy')} />
            </div>
            <p className="mt-1 font-serif text-[17px] leading-relaxed text-ink" data-ew-fixed><PickText text={g.fixed} /></p>
          </>}
          {nice.length > 0 && <ul className="mt-2 flex flex-col gap-2.5">{nice.map((m, k) => <Note key={k} m={m} answer={answer} fixed={fixed} />)}</ul>}
          {g.note && <p className="mt-2 text-[13px] text-mute leading-relaxed">{g.note}</p>}
        </section>
      )}

      {step > 0 && challenge && g.challengeNote && <p className="text-[13px] text-mute">{t('ew.challenge', { c: challenge })} · {g.challengeNote}</p>}
      <PickSuggestions />
      <AskPanel />

      {!retry && source && (
        <section className="border-t border-line pt-3" data-ew-original>
          <b className="text-xs font-semibold text-mute tracking-wide">{t('ew.original')}</b>
          <div className="mt-1"><ExprSourceLine source={source} /></div>
        </section>
      )}
      {!retry && used && step < EXPR_MAX_LEVEL && (
        <p className="text-xs text-mute leading-relaxed" data-ew-next-tip>
          {g.nextTip || t(step === 0 ? 'ew.nextChallenge0' : step === 1 ? 'ew.nextChallenge1' : 'ew.nextChallenge2')}
        </p>
      )}
      {!retry && used && step >= EXPR_MAX_LEVEL && <p className="text-xs text-mute">{t('ew.levelMax')}</p>}
    </div>
  );
};
