// 学后 3 分钟输出（B2.3）电脑弹窗与手机抽屉共用的逻辑：30 秒复述计时、选本集短语造句、
// AI 给 1 处地道改法并朗读、用户主动点才存卡。找是哪一集、关闭方式与外观留在各端组件里。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { aiRouter } from '../utils/aiConfig';
import type { DictLang } from '../utils/dictionary';
import { getLang } from '../utils/i18n';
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

const RETELL_SECONDS = 30;

type Looked = { word: string; line: Subtitle };
type BoundFeedback = { result: SpeakFeedbackResult; phrase: string; userSentence: string };
export type SpeakSaveState = 'idle' | 'saving' | 'saved' | 'already';

/** Lines to draw prompts from: the passed ones, else the whole episode's subtitles (so Step 1 keywords still populate). */
export function useSpeakLines(lines: Subtitle[], record: VideoRecord | null): Subtitle[] {
  return useMemo(
    () => (lines.length > 0 ? lines : (record?.subtitleText ? parseSRT(record.subtitleText) : [])),
    [lines, record?.subtitleText],
  );
}

export function useSpeakOutput({ record, lang, looked, lines }: {
  /** The episode; null = unknown (keywords/phrases not loaded, save refused). */
  record: VideoRecord | null;
  lang: DictLang | null;
  looked: Looked[];
  /** Already resolved through useSpeakLines. */
  lines: Subtitle[];
}) {
  const uiLang = getLang();
  const [step, setStep] = useState<1 | 2>(1);
  const [epKeywords, setEpKeywords] = useState<string[]>([]);
  const [epPhrases, setEpPhrases] = useState<string[]>([]);
  const [epPhraseLines, setEpPhraseLines] = useState<Record<string, number>>({});

  // Step 1: 30s retell timer & optional scratchpad
  const [leftSec, setLeftSec] = useState(RETELL_SECONDS);
  const [running, setRunning] = useState(false);
  const [retellText, setRetellText] = useState('');

  // Step 2: phrase sentence + 1 natural AI improvement + TTS shadowing + explicit save
  const [pickedPhrase, setPickedPhrase] = useState('');
  const [sentence, setSentence] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [feedback, setFeedback] = useState<BoundFeedback | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [saveState, setSaveState] = useState<SpeakSaveState>('idle');
  const abortRef = useRef<AbortController | null>(null);
  const clipRef = useRef<Clip | null>(null);
  const aliveRef = useRef(true);
  const playSeqRef = useRef(0);
  const reqSeqRef = useRef(0);

  const aiReady = !!aiRouter('speak');

  // The episode's cached keywords / phrases (never generated here), plus the line each one came from.
  const recId = record?.id;
  const recSrt = record?.subtitleText;
  useEffect(() => {
    if (!recId || recSrt == null) return;
    let live = true;
    void Promise.all([
      readKeywords(recId, recSrt).catch(() => null),
      readPhrases(recId, recSrt).catch(() => null),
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
  }, [recId, recSrt]);

  const prompts = useMemo(
    () => pickOutputPrompts({ keywords: epKeywords, phrases: epPhrases, looked, lines, lang }),
    [epKeywords, epPhrases, looked, lines, lang],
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
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
      stopAudio();
    };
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
      playClip(clip, () => {
        if (aliveRef.current && playSeqRef.current === seq) setSpeaking(false);
      });
    } catch {
      if (aliveRef.current && playSeqRef.current === seq) setSpeaking(false);
    }
  };

  // Any edit to the phrase/sentence drops the in-flight request and the old answer (it no longer matches).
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

  const pickPhrase = (p: string) => {
    if (p === pickedPhrase) return;
    invalidateCoach();
    setPickedPhrase(p);
  };

  const editSentence = (value: string) => {
    invalidateCoach();
    setSentence(value);
  };

  const toggleTimer = () => setRunning(r => !r);
  const resetTimer = () => { setRunning(false); setLeftSec(RETELL_SECONDS); };
  const toStep2 = () => { setRunning(false); setStep(2); };
  const backToStep1 = () => setStep(1);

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
        lang: lang ?? '',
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

  const saveCard = async () => {
    if (!activeFeedback || !record || saveState !== 'idle') return;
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
        lines,
      });
      if (aliveRef.current && reqSeqRef.current === seq) setSaveState(out === 'already_exists' ? 'already' : 'saved');
    } catch (e) {
      console.error(e);
      if (aliveRef.current && reqSeqRef.current === seq) setSaveState('idle');
    }
  };

  return {
    step, toStep2, backToStep1,
    leftSec, running, toggleTimer, resetTimer, retellText, setRetellText,
    prompts, pickedPhrase, pickPhrase, sentence, editSentence, estTokens, aiReady,
    busy, err, activeFeedback, speaking, playNatural, askCoach, saveState, saveCard,
  };
}
