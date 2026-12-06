// 学后 3 分钟输出弹窗（B2.3，默认关闭）：步 1 用 2～3 个关键词口头/打字复述 30s，
// 步 2 用本集短语造句 → 快档 AI 只给 1 处最地道改法 + Edge TTS 跟读，仅用户主动点才存卡。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, BookmarkCheck, BookmarkPlus, Loader2, MessageSquare, Pause, Play, RotateCcw, Volume2, X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { aiRouter } from '../utils/aiConfig';
import type { DictLang } from '../utils/dictionary';
import { getLang, useT } from '../utils/i18n';
import { readKeywords } from '../utils/keywordPrep';
import { detectLang } from '../utils/langDetect';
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
import { getAllVideoRecords } from '../utils/videoStorage';
import { inferVideoLang } from '../utils/vocabBrain';
import { Btn, Card, Stamp, inputCls } from './ui';
import type { Looked } from './WatchSummary';

interface Props {
  title: string;
  record?: VideoRecord | null;
  lang?: DictLang | null;
  looked?: Looked[];
  lines?: Subtitle[];
  onClose: () => void;
}

const RETELL_SECONDS = 30;

/** Safely resolve the episode record: ONLY explicit propRecord or exact subtitle match (NEVER an unrelated record). */
export function resolveSpeakRecord(
  propRecord: VideoRecord | null | undefined,
  allRecords: readonly VideoRecord[],
  lines: readonly Subtitle[],
  looked: readonly Looked[],
): VideoRecord | null {
  if (propRecord) return propRecord;
  const sample = lines[0]?.text || looked[0]?.line.text || '';
  if (!sample) return null;
  return allRecords.find(r => r.subtitleText.includes(sample)) ?? null;
}

const SpeakOutputModal: React.FC<Props> = ({ title, record: propRecord, lang: propLang, looked = [], lines = [], onClose }) => {
  const t = useT();
  const uiLang = getLang();
  const [step, setStep] = useState<1 | 2>(1);
  const [record, setRecord] = useState<VideoRecord | null>(propRecord ?? null);
  const [epKeywords, setEpKeywords] = useState<string[]>([]);
  const [epPhrases, setEpPhrases] = useState<string[]>([]);
  const [epPhraseLines, setEpPhraseLines] = useState<Record<string, number>>({});

  // Step 1: 30s retell timer & optional scratchpad
  const [leftSec, setLeftSec] = useState(RETELL_SECONDS);
  const [running, setRunning] = useState(false);
  const [retellText, setRetellText] = useState('');

  // Step 2: phrase sentence + 1 natural AI improvement + TTS shadowing + explicit save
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
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const aliveRef = useRef(true);
  const playSeqRef = useRef(0);
  const reqSeqRef = useRef(0);

  const aiReady = !!aiRouter('speak');

  // Resolve record safely (never picking an unrelated fallback record) & load cached keywords/phrases.
  useEffect(() => {
    let live = true;
    const findRecord = async (): Promise<VideoRecord | null> => {
      if (propRecord) return propRecord;
      const all = await getAllVideoRecords().catch(() => [] as VideoRecord[]);
      return resolveSpeakRecord(propRecord, all, lines, looked);
    };
    void findRecord().then(async rec => {
      if (!live) return;
      setRecord(rec);
      if (!rec) return;
      const [kw, ph] = await Promise.all([
        readKeywords(rec.id, rec.subtitleText).catch(() => null),
        readPhrases(rec.id, rec.subtitleText).catch(() => null),
      ]);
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
  }, [propRecord, lines, looked]);

  // When saved/missed lines are empty but we have the episode record, parse its SRT so Step 1 keywords still populate.
  const effectiveLines = useMemo(
    () => (lines.length > 0 ? lines : (record?.subtitleText ? parseSRT(record.subtitleText) : [])),
    [lines, record?.subtitleText],
  );

  const effectiveLang: DictLang | null = useMemo(() => {
    if (propLang) return propLang;
    if (record) return inferVideoLang(record);
    return detectLang([...effectiveLines.map(l => l.text), ...looked.map(w => w.line.text)]);
  }, [propLang, record, effectiveLines, looked]);

  const prompts = useMemo(
    () => pickOutputPrompts({ keywords: epKeywords, phrases: epPhrases, looked, lines: effectiveLines, lang: effectiveLang }),
    [epKeywords, epPhrases, looked, effectiveLines, effectiveLang],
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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onCloseRef.current(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      aliveRef.current = false;
      window.removeEventListener('keydown', onKey, true);
      abortRef.current?.abort();
      stopAudio();
    };
  }, []);

  const estTokens = useMemo(
    () => estimateSpeakTokens(sentence, pickedPhrase, effectiveLang ?? '', uiLang),
    [sentence, pickedPhrase, effectiveLang, uiLang],
  );

  const playNatural = async (text: string) => {
    stopAudio();
    const seq = playSeqRef.current;
    setSpeaking(true);
    try {
      const clip = await loadClip(text, effectiveLang ?? 'en');
      if (!aliveRef.current || playSeqRef.current !== seq) { releaseClip(clip); return; }
      clipRef.current = clip;
      playClip(clip, () => {
        if (aliveRef.current && playSeqRef.current === seq) setSpeaking(false);
      });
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
    setBusy(true);
    setErr('');
    setFeedback(null);
    setSaveState('idle');
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await requestSpeakFeedback({
        sentence: submittedSentence,
        phrase: submittedPhrase,
        lang: effectiveLang ?? '',
        uiLang,
        signal: ac.signal,
      });
      if (!aliveRef.current || ac.signal.aborted || reqSeqRef.current !== seq) return;
      setFeedback({ result: res, phrase: submittedPhrase, userSentence: submittedSentence });
      void playNatural(res.natural);
    } catch (e) {
      if (aliveRef.current && !ac.signal.aborted && reqSeqRef.current === seq) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (aliveRef.current && reqSeqRef.current === seq) setBusy(false);
    }
  };

  const onSaveCard = async () => {
    if (!activeFeedback || !record || saveState === 'saving' || saveState === 'saved' || saveState === 'already') return;
    const seq = reqSeqRef.current;
    setSaveState('saving');
    try {
      const out = await saveSpeakCard({
        record,
        phrase: activeFeedback.phrase,
        phraseLine: epPhraseLines[activeFeedback.phrase.trim().toLowerCase()],
        userSentence: activeFeedback.userSentence,
        feedback: activeFeedback.result,
        lang: effectiveLang,
        lines: effectiveLines,
      });
      if (aliveRef.current && reqSeqRef.current === seq) setSaveState(out === 'already_exists' ? 'already' : 'saved');
    } catch (e) {
      console.error(e);
      if (aliveRef.current && reqSeqRef.current === seq) setSaveState('idle');
    }
  };

  const node = (
    <div className="fixed inset-0 z-[60] bg-black/50 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card
        className="w-full max-w-lg max-h-[86vh] flex flex-col shadow-lift"
        role="dialog"
        aria-modal="true"
        aria-label={t('speak.title')}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-6 pt-5 pb-3 flex items-start justify-between gap-3 border-b border-line">
          <div className="min-w-0">
            <h3 className="text-lg font-semibold leading-tight flex items-center gap-2">
              <MessageSquare size={17} className="text-accent shrink-0" /> {t('speak.title')}
            </h3>
            <p className="mt-0.5 text-xs text-mute truncate">{title}</p>
          </div>
          <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')}><X size={16} /></Btn>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 flex flex-col gap-4">
          {step === 1 ? (
            <>
              <div className="flex items-center justify-between">
                <Stamp tone="accent-soft">{t('speak.step1Tag')}</Stamp>
                <span className="text-sm font-mono tabular-nums text-ink">{leftSec}s</span>
              </div>
              <p className="text-sm text-mute leading-relaxed">{t('speak.step1Hint')}</p>
              {prompts.keywords.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {prompts.keywords.map(kw => (
                    <span key={kw} className="px-3 py-1 rounded-full bg-shade text-sm font-medium text-ink">{kw}</span>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-2">
                <Btn size="sm" tone={running ? 'white' : 'accent'} onClick={() => setRunning(r => !r)}>
                  {running ? <><Pause size={14} /> {t('speak.timerPause')}</> : <><Play size={14} fill="currentColor" /> {t('speak.timerStart')}</>}
                </Btn>
                <Btn size="sm" flat onClick={() => { setRunning(false); setLeftSec(RETELL_SECONDS); }}>
                  <RotateCcw size={14} /> {t('speak.timerReset')}
                </Btn>
              </div>
              <textarea
                rows={3}
                value={retellText}
                onChange={e => setRetellText(e.target.value)}
                placeholder={t('speak.retellPlaceholder')}
                className={`${inputCls} !h-auto py-2.5 resize-none`}
              />
            </>
          ) : (
            <>
              <div className="flex items-center justify-between">
                <Stamp tone="accent-soft">{t('speak.step2Tag')}</Stamp>
                <span className="text-xs text-mute tabular-nums">{t('story.estTokens', { n: estTokens })}</span>
              </div>
              <p className="text-sm text-mute leading-relaxed">{t('speak.step2Hint')}</p>
              {prompts.phrases.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {prompts.phrases.map(p => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => { if (p === pickedPhrase) return; invalidateCoach(); setPickedPhrase(p); }}
                      className={`px-2.5 py-1 rounded-full text-xs transition-colors ${
                        pickedPhrase === p ? 'bg-accent text-white font-medium' : 'bg-shade text-ink hover:bg-line'
                      }`}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              )}
              <textarea
                rows={2}
                value={sentence}
                onChange={e => { invalidateCoach(); setSentence(e.target.value); }}
                placeholder={pickedPhrase ? t('speak.sentenceWithPhrase', { phrase: pickedPhrase }) : t('speak.sentencePlaceholder')}
                className={`${inputCls} !h-auto py-2.5 resize-none`}
              />
              {!aiReady && <p className="text-xs text-accent">{t('story.needAi')}</p>}
              {err && <p className="text-xs text-accent" role="alert">{err === 'speak:bad_response' ? t('speak.errBadResponse') : err}</p>}

              {activeFeedback && (
                <div className="p-4 rounded-xl bg-shade flex flex-col gap-2.5 fade-in">
                  <div className="flex items-start gap-2">
                    <div className="flex-1 min-w-0">
                      <span className="text-[11px] font-medium text-accent block mb-0.5">{t('speak.naturalLabel')}</span>
                      <p className="font-serif text-[17px] leading-relaxed text-ink">{activeFeedback.result.natural}</p>
                    </div>
                    <Btn square size="sm" onClick={() => { void playNatural(activeFeedback.result.natural); }} disabled={speaking} title={t('speak.playTts')}>
                      <Volume2 size={15} />
                    </Btn>
                  </div>
                  {activeFeedback.result.why && <p className="text-xs text-mute leading-relaxed">{activeFeedback.result.why}</p>}
                  {record && (
                    <div className="pt-1 flex items-center justify-between gap-2">
                      <span className="text-xs text-mute">
                        {saveState === 'already' ? t('story.alreadyInDeck') : saveState === 'saved' ? t('speak.savedCard') : ''}
                      </span>
                      <Btn
                        size="sm"
                        tone={saveState === 'saved' || saveState === 'already' ? 'accent-soft' : 'white'}
                        disabled={saveState !== 'idle'}
                        onClick={() => { void onSaveCard(); }}
                      >
                        {saveState === 'saved' || saveState === 'already' ? <BookmarkCheck size={14} /> : <BookmarkPlus size={14} />}
                        {t(saveState === 'saved' ? 'speak.savedBtn' : saveState === 'already' ? 'story.alreadyInDeck' : 'speak.saveCard')}
                      </Btn>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="px-6 py-4 border-t border-line flex items-center justify-between gap-2.5">
          {step === 1 ? (
            <>
              <Btn flat onClick={onClose}>{t('common.close')}</Btn>
              <Btn tone="accent" onClick={() => { setRunning(false); setStep(2); }}>
                {t('speak.toStep2')} <ArrowRight size={15} />
              </Btn>
            </>
          ) : (
            <>
              <Btn flat onClick={() => setStep(1)}>{t('speak.backStep1')}</Btn>
              <div className="flex items-center gap-2">
                <Btn flat onClick={onClose}>{t('common.close')}</Btn>
                <Btn tone="accent" disabled={!aiReady || !sentence.trim() || busy} onClick={() => { void askCoach(); }}>
                  {busy ? <><Loader2 size={14} className="animate-spin" /> {t('speak.checking')}</> : t('speak.getNatural')}
                </Btn>
              </div>
            </>
          )}
        </div>
      </Card>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
};

export default SpeakOutputModal;
