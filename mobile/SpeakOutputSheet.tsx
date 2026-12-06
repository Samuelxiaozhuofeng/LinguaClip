// Mobile 3-min post-study output bottom sheet (B2.3, default OFF; zero @tauri-apps/* imports).
// Step 1: 30s oral/typed retell with 2–3 episode keywords. Step 2: phrase sentence -> 1 natural AI improvement + TTS + explicit Save.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { aiRouter } from '../utils/aiConfig';
import type { DictLang } from '../utils/dictionary';
import { getLang, useT } from '../utils/i18n';
import { readKeywords } from '../utils/keywordPrep';
import { readPhrases } from '../utils/phrasePrep';
import {
  estimateSpeakTokens,
  pickOutputPrompts,
  requestSpeakFeedback,
  saveSpeakCard,
  type SpeakFeedbackResult,
} from '../utils/speakOutput';
import { loadClip, playClip, releaseClip, stopClip, type Clip } from '../utils/speech';
import { parseSRT } from '../utils/srtParser';
import { useBackClose } from './backClose';
import { btnPlain, btnPrimary } from './ui';

interface Props {
  title: string;
  record: VideoRecord;
  lang: DictLang | null;
  looked: { word: string; line: Subtitle }[];
  lines: Subtitle[];
  onClose: () => void;
}

const RETELL_SECONDS = 30;

export const SpeakOutputSheet: React.FC<Props> = ({ title, record, lang, looked, lines, onClose }) => {
  const t = useT();
  const uiLang = getLang();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useBackClose(true, () => onCloseRef.current());

  const [step, setStep] = useState<1 | 2>(1);
  const [epKeywords, setEpKeywords] = useState<string[]>([]);
  const [epPhrases, setEpPhrases] = useState<string[]>([]);
  const [epPhraseLines, setEpPhraseLines] = useState<Record<string, number>>({});
  const [leftSec, setLeftSec] = useState(RETELL_SECONDS);
  const [running, setRunning] = useState(false);
  const [retellText, setRetellText] = useState('');
  type BoundFeedback = { result: SpeakFeedbackResult; phrase: string; userSentence: string };
  const [pickedPhrase, setPickedPhrase] = useState('');
  const [sentence, setSentence] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [feedback, setFeedback] = useState<BoundFeedback | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'already'>('idle');
  const abortRef = useRef<AbortController | null>(null);
  const clipRef = useRef<Clip | null>(null);
  const aliveRef = useRef(true);
  const playSeqRef = useRef(0);
  const reqSeqRef = useRef(0);
  const aiReady = !!aiRouter('speak');

  useEffect(() => {
    let live = true;
    Promise.all([
      readKeywords(record.id, record.subtitleText).catch(() => null),
      readPhrases(record.id, record.subtitleText).catch(() => null),
    ]).then(([kw, ph]) => {
      if (!live) return;
      const lineMap: Record<string, number> = {};
      if (ph?.items?.length) {
        setEpPhrases([...new Set<string>(ph.items.map(p => p.base))]);
        for (const p of ph.items) {
          const key = p.base.trim().toLowerCase();
          if (key && !(key in lineMap) && Number.isInteger(p.line)) lineMap[key] = p.line;
        }
      }
      if (kw?.words?.length) {
        setEpKeywords(kw.words.map(w => w.word));
        for (const w of kw.words) {
          const key = w.word.trim().toLowerCase();
          if (key && !(key in lineMap) && Number.isInteger(w.line)) lineMap[key] = w.line;
        }
      }
      setEpPhraseLines(lineMap);
    });
    return () => { live = false; };
  }, [record.id, record.subtitleText]);

  const effectiveLines = useMemo(
    () => (lines.length > 0 ? lines : (record.subtitleText ? parseSRT(record.subtitleText) : [])),
    [lines, record.subtitleText],
  );
  const prompts = useMemo(
    () => pickOutputPrompts({ keywords: epKeywords, phrases: epPhrases, looked, lines: effectiveLines, lang }),
    [epKeywords, epPhrases, looked, effectiveLines, lang],
  );

  useEffect(() => {
    if (!pickedPhrase && !busy && !feedback && !sentence.trim() && prompts.phrases.length > 0) {
      setPickedPhrase(prompts.phrases[0]);
    }
  }, [prompts.phrases, pickedPhrase, busy, feedback, sentence]);

  useEffect(() => {
    if (!running) return;
    if (leftSec <= 0) { setRunning(false); return; }
    const id = window.setTimeout(() => setLeftSec(s => Math.max(0, s - 1)), 1000);
    return () => window.clearTimeout(id);
  }, [running, leftSec]);

  const stopAudio = () => {
    playSeqRef.current++;
    stopClip();
    if (clipRef.current) { releaseClip(clipRef.current); clipRef.current = null; }
    if (aliveRef.current) setSpeaking(false);
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; abortRef.current?.abort(); stopAudio(); };
  }, []);

  const estTokens = useMemo(
    () => estimateSpeakTokens(sentence, pickedPhrase, lang ?? '', uiLang),
    [sentence, pickedPhrase, lang, uiLang],
  );

  const playNatural = async (text: string) => {
    stopAudio();
    const seq = playSeqRef.current;
    setSpeaking(true);
    try {
      const clip = await loadClip(text, lang ?? 'en');
      if (!aliveRef.current || playSeqRef.current !== seq) { releaseClip(clip); return; }
      clipRef.current = clip;
      playClip(clip, () => { if (aliveRef.current && playSeqRef.current === seq) setSpeaking(false); });
    } catch {
      if (aliveRef.current && playSeqRef.current === seq) setSpeaking(false);
    }
  };

  const invalidateCoach = () => {
    reqSeqRef.current++;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    stopAudio();
    setBusy(false);
    setErr('');
    setFeedback(null);
    setSaveState('idle');
  };

  const activeFeedback = feedback && feedback.phrase === pickedPhrase && feedback.userSentence === sentence
    ? feedback
    : null;

  const askCoach = async () => {
    if (busy || !aiReady || !sentence.trim()) return;
    stopAudio();
    const submittedSentence = sentence;
    const submittedPhrase = pickedPhrase;
    const seq = ++reqSeqRef.current;
    setBusy(true); setErr(''); setFeedback(null); setSaveState('idle');
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await requestSpeakFeedback({ sentence: submittedSentence, phrase: submittedPhrase, lang: lang ?? '', uiLang, signal: ac.signal });
      if (!aliveRef.current || ac.signal.aborted || reqSeqRef.current !== seq) return;
      setFeedback({ result: res, phrase: submittedPhrase, userSentence: submittedSentence });
      void playNatural(res.natural);
    } catch (e) {
      if (aliveRef.current && !ac.signal.aborted && reqSeqRef.current === seq) setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (aliveRef.current && reqSeqRef.current === seq) setBusy(false);
    }
  };

  const onSaveCard = async () => {
    if (!activeFeedback || saveState !== 'idle') return;
    const seq = reqSeqRef.current;
    setSaveState('saving');
    try {
      const out = await saveSpeakCard({
        record,
        phrase: activeFeedback.phrase,
        phraseLine: epPhraseLines[activeFeedback.phrase.trim().toLowerCase()],
        userSentence: activeFeedback.userSentence,
        feedback: activeFeedback.result,
        lang,
        lines: effectiveLines,
      });
      if (aliveRef.current && reqSeqRef.current === seq) setSaveState(out === 'already_exists' ? 'already' : 'saved');
    } catch (e) {
      console.error(e);
      if (aliveRef.current && reqSeqRef.current === seq) setSaveState('idle');
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end" role="dialog" aria-label={t('speak.title')} data-testid="mobile-speak-sheet">
      <button type="button" aria-label={t('m.close')} className="absolute inset-0 bg-black/35" onClick={onClose} />
      <div className="relative max-h-[88vh] supports-[height:1dvh]:max-h-[88dvh] overflow-y-auto bg-page rounded-t-[22px] shadow-lift px-5 pt-4 pb-[max(24px,env(safe-area-inset-bottom))] flex flex-col gap-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">{t('speak.title')}</h2>
            <p className="text-xs text-mute truncate">{title}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('m.close')} className="w-10 h-10 -mr-2 text-mute text-xl flex items-center justify-center">×</button>
        </div>

        {step === 1 ? (
          <>
            <div className="flex items-center justify-between text-xs">
              <span className="px-2.5 py-0.5 rounded-full bg-accent-soft text-accent font-medium">{t('speak.step1Tag')}</span>
              <span className="font-mono text-sm tabular-nums text-ink">{leftSec}s</span>
            </div>
            <p className="text-[13px] text-mute leading-relaxed">{t('speak.step1Hint')}</p>
            {prompts.keywords.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {prompts.keywords.map(kw => <span key={kw} className="px-3 py-1 rounded-full bg-shade text-sm font-medium text-ink">{kw}</span>)}
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={() => setRunning(r => !r)} className={`${running ? btnPlain : btnPrimary} h-11 px-4 text-sm`}>
                {running ? t('speak.timerPause') : t('speak.timerStart')}
              </button>
              <button type="button" onClick={() => { setRunning(false); setLeftSec(RETELL_SECONDS); }} className={`${btnPlain} h-11 px-4 text-sm`}>
                {t('speak.timerReset')}
              </button>
            </div>
            <textarea rows={3} value={retellText} onChange={e => setRetellText(e.target.value)} placeholder={t('speak.retellPlaceholder')}
              className="w-full rounded-xl border border-line bg-paper px-3.5 py-2.5 text-sm text-ink placeholder:text-mute resize-none" />
            <button type="button" onClick={() => { setRunning(false); setStep(2); }} className={btnPrimary}>{t('speak.toStep2')}</button>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between text-xs">
              <span className="px-2.5 py-0.5 rounded-full bg-accent-soft text-accent font-medium">{t('speak.step2Tag')}</span>
              <span className="text-mute tabular-nums">{t('story.estTokens', { n: estTokens })}</span>
            </div>
            <p className="text-[13px] text-mute leading-relaxed">{t('speak.step2Hint')}</p>
            {prompts.phrases.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {prompts.phrases.map(p => (
                  <button key={p} type="button" onClick={() => { if (p === pickedPhrase) return; invalidateCoach(); setPickedPhrase(p); }}
                    className={`min-h-[36px] px-3 rounded-full text-xs ${pickedPhrase === p ? 'bg-accent text-white font-medium' : 'bg-shade text-ink'}`}>
                    {p}
                  </button>
                ))}
              </div>
            )}
            <textarea rows={2} value={sentence} onChange={e => { invalidateCoach(); setSentence(e.target.value); }}
              placeholder={pickedPhrase ? t('speak.sentenceWithPhrase', { phrase: pickedPhrase }) : t('speak.sentencePlaceholder')}
              className="w-full rounded-xl border border-line bg-paper px-3.5 py-2.5 text-sm text-ink placeholder:text-mute resize-none" />
            {!aiReady && <p className="text-xs text-accent">{t('story.needAi')}</p>}
            {err && <p className="text-xs text-accent" role="alert">{err === 'speak:bad_response' ? t('speak.errBadResponse') : err}</p>}
            {activeFeedback && (
              <div className="rounded-xl bg-shade px-3.5 py-3 flex flex-col gap-2">
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <span className="text-[11px] font-medium text-accent block">{t('speak.naturalLabel')}</span>
                    <p className="font-serif text-[16px] leading-relaxed text-ink">{activeFeedback.result.natural}</p>
                  </div>
                  <button type="button" disabled={speaking} onClick={() => { void playNatural(activeFeedback.result.natural); }}
                    className="shrink-0 min-h-[40px] px-3 rounded-lg bg-page text-xs font-medium text-ink shadow-card disabled:opacity-50">
                    {t('speak.playTts')}
                  </button>
                </div>
                {activeFeedback.result.why && <p className="text-xs text-mute leading-relaxed">{activeFeedback.result.why}</p>}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-xs text-mute">
                    {saveState === 'already' ? t('story.alreadyInDeck') : saveState === 'saved' ? t('speak.savedCard') : ''}
                  </span>
                  <button type="button" disabled={saveState !== 'idle'} onClick={() => { void onSaveCard(); }}
                    className={`min-h-[40px] px-3.5 rounded-lg text-xs font-medium disabled:opacity-60 ${saveState === 'saved' || saveState === 'already' ? 'bg-accent-soft text-accent' : 'bg-page text-ink shadow-card'}`}>
                    {t(saveState === 'saved' ? 'speak.savedBtn' : saveState === 'already' ? 'story.alreadyInDeck' : 'speak.saveCard')}
                  </button>
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2.5">
              <button type="button" onClick={() => setStep(1)} className={btnPlain}>{t('speak.backStep1')}</button>
              <button type="button" disabled={!aiReady || !sentence.trim() || busy} onClick={() => { void askCoach(); }} className={`${btnPrimary} disabled:opacity-50`}>
                {busy ? t('speak.checking') : t('speak.getNatural')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
