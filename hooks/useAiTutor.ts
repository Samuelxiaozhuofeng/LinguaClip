// AI 追问（B1.3）电脑抽屉与手机抽屉共用的逻辑：发问、流式回复、最多 6 轮、关窗/切句立即中止、「记到这张卡」。
// 两端组件只管外观与关闭方式（电脑 Esc / 手机返回键）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import { AiError } from '../utils/aiClient';
import { visionErrorMeta } from '../utils/aiVisionFormat';
import {
  askTutorStream,
  canAskTutor,
  tutorQuickPrompts,
  MAX_TUTOR_TURNS,
  type TutorTurn,
} from '../utils/aiTutor';
import type { DictLang } from '../utils/dictionary';
import { useLang } from '../utils/i18n';
import { saveTutorNote } from '../utils/reviewNotes';

export interface TutorTarget {
  recordId: string;
  videoName: string;
  videoPath?: string;
  title?: string;
  lang?: DictLang | null;
  generated?: boolean;
  line: Subtitle;
  before: string[];
  after: string[];
  word?: string;
  extra?: string;
}

export type TutorMsg = TutorTurn & { id: string; streaming?: boolean };
export type TutorSaveState = 'idle' | 'saving' | 'saved' | 'fail';

export function useAiTutor(target: TutorTarget, onClose: () => void) {
  const uiLang = useLang();
  const langKey = uiLang === 'en' ? 'en' : 'zh';
  const ready = canAskTutor();

  const [msgs, setMsgs] = useState<TutorMsg[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveStates, setSaveStates] = useState<Record<string, TutorSaveState>>({});

  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);
  const msgsRef = useRef(msgs);
  msgsRef.current = msgs;

  const stopStream = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setBusy(false);
  }, []);

  const handleClose = useCallback(() => {
    stopStream();
    onClose();
  }, [stopStream, onClose]);

  // Abort & reset when switching target line/word, and abort immediately on unmount.
  const targetKey = `${target.recordId}:${target.line.id}:${target.word ?? ''}`;
  useEffect(() => {
    stopStream();
    setMsgs([]);
    setDraft('');
    setError(null);
    setSaveStates({});
  }, [targetKey, stopStream]);

  useEffect(() => () => stopStream(), [stopStream]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, error]);

  const clearChat = useCallback(() => {
    stopStream();
    setMsgs([]);
    setError(null);
  }, [stopStream]);

  const sendQuestion = useCallback(async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || !ready) return;
    stopStream();

    // Keep only complete (user, assistant) pairs, preserving original Msg.id so prior saveStates stay intact.
    const priorPairs: TutorMsg[][] = [];
    const curMsgs = msgsRef.current;
    for (let i = 0; i < curMsgs.length; i++) {
      const u = curMsgs[i];
      if (u.role !== 'user' || !u.content.trim()) continue;
      const a = curMsgs[i + 1];
      if (a && a.role === 'assistant' && !a.streaming && a.content.trim()) {
        priorPairs.push([u, a]);
        i++;
      }
    }
    const keptMsgs = priorPairs.slice(-(MAX_TUTOR_TURNS - 1)).flat();
    const trimmedPrior: TutorTurn[] = keptMsgs.map(({ role, content }) => ({ role, content }));

    const userId = `u-${++seqRef.current}`;
    const aiId = `a-${++seqRef.current}`;
    const ac = new AbortController();
    abortRef.current = ac;

    setDraft('');
    setError(null);
    setBusy(true);
    setMsgs([
      ...keptMsgs,
      { id: userId, role: 'user', content: q },
      { id: aiId, role: 'assistant', content: '', streaming: true },
    ]);

    try {
      const res = await askTutorStream({
        context: {
          lineText: target.line.text,
          before: target.before,
          after: target.after,
          word: target.word,
          title: target.title ?? target.videoName,
          lang: target.lang,
          uiLang: langKey,
          extra: target.extra,
        },
        history: trimmedPrior,
        question: q,
        signal: ac.signal,
        onDelta: chunk => {
          if (ac.signal.aborted) return;
          setMsgs(prev => prev.map(m => (m.id === aiId ? { ...m, content: m.content + chunk } : m)));
        },
      });
      if (ac.signal.aborted) return;
      setMsgs(prev => prev.map(m => (m.id === aiId ? { ...m, content: res.content, streaming: false } : m)));
    } catch (err) {
      // Drop the empty AI bubble either way; a real failure (not our own abort) also shows why.
      setMsgs(prev => prev.filter(m => !(m.id === aiId && !m.content.trim())).map(m => (m.id === aiId ? { ...m, streaming: false } : m)));
      if (!(ac.signal.aborted || (err instanceof AiError && err.code === 'aborted'))) {
        const msg = err instanceof AiError && err.kind
          ? visionErrorMeta(err.kind, langKey, { status: err.status, detail: err.detail }).message
          : (err instanceof Error ? err.message : String(err));
        setError(msg);
      }
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }, [ready, stopStream, target, langKey]);

  const saveNote = async (msg: TutorMsg) => {
    const curState = saveStates[msg.id];
    if (curState === 'saving' || curState === 'saved' || target.generated || !msg.content.trim()) return;
    setSaveStates(s => ({ ...s, [msg.id]: 'saving' }));
    try {
      const saved = await saveTutorNote({
        ref: {
          videoId: target.recordId,
          videoName: target.videoName,
          videoPath: target.videoPath,
          text: target.line.text,
          start: target.line.startTime,
          end: target.line.endTime,
        },
        word: target.word,
        note: msg.content,
        generated: target.generated,
      });
      setSaveStates(s => ({ ...s, [msg.id]: saved ? 'saved' : 'fail' }));
    } catch {
      setSaveStates(s => ({ ...s, [msg.id]: 'fail' }));
    }
  };

  const quickPrompts = useMemo(() => tutorQuickPrompts(!!target.word, langKey), [target.word, langKey]);
  const turnCount = msgs.filter(m => m.role === 'user').length;

  return {
    ready, msgs, draft, setDraft, busy, error, saveStates, listRef, quickPrompts, turnCount, maxTurns: MAX_TUTOR_TURNS,
    stopStream, handleClose, clearChat, sendQuestion, saveNote,
  };
}
