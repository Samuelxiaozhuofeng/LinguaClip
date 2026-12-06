// 手机端句子旁流式 AI 追问抽屉（B1.3）：复用 utils/aiTutor.ts 与 utils/reviewNotes.ts，关抽屉/切句即刻 abort。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import { AiError } from '../utils/aiClient';
import { visionErrorMeta } from '../utils/aiVisionFormat';
import {
  askTutorStream,
  canAskTutor,
  MAX_TUTOR_TURNS,
  tutorQuickPrompts,
  type TutorTurn,
} from '../utils/aiTutor';
import type { DictLang } from '../utils/dictionary';
import { useLang, useT } from '../utils/i18n';
import { saveTutorNote } from '../utils/reviewNotes';
import { useBackClose } from './backClose';

export interface MobileTutorTarget {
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

type Msg = TutorTurn & { id: string; streaming?: boolean };
type SaveState = 'idle' | 'saving' | 'saved' | 'fail';

export const AiTutorSheet: React.FC<{
  target: MobileTutorTarget;
  onClose: () => void;
}> = ({ target, onClose }) => {
  const t = useT();
  const uiLang = useLang();
  const langKey = uiLang === 'en' ? 'en' : 'zh';
  const ready = canAskTutor();

  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});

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

  useBackClose(true, handleClose);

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

  const sendQuestion = useCallback(async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || !ready) return;
    stopStream();

    const priorPairs: Msg[][] = [];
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
      if (ac.signal.aborted || (err instanceof AiError && err.code === 'aborted')) {
        setMsgs(prev => prev.filter(m => !(m.id === aiId && !m.content.trim())).map(m => (m.id === aiId ? { ...m, streaming: false } : m)));
      } else {
        setMsgs(prev => prev.filter(m => !(m.id === aiId && !m.content.trim())).map(m => (m.id === aiId ? { ...m, streaming: false } : m)));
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

  const handleSaveNote = async (msg: Msg) => {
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

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={t('tutor.title')}
      data-testid="ai-tutor-sheet"
    >
      <button type="button" aria-label={t('m.close')} className="absolute inset-0 bg-black/25" onClick={handleClose} />
      <div className="relative h-[80vh] supports-[height:1dvh]:h-[80dvh] bg-page rounded-t-[22px] shadow-lift flex flex-col">
        <div className="pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-[5px] rounded-full bg-line" />
        </div>

        <div className="px-5 pb-2.5 flex items-center gap-2 border-b border-shade shrink-0">
          <h2 className="text-[17px] font-semibold text-ink">{t('tutor.title')}</h2>
          <span className="px-2 py-0.5 rounded-full bg-shade text-xs text-mute">
            {t('tutor.turns', { n: turnCount, max: MAX_TUTOR_TURNS })}
          </span>
          <div className="flex-1" />
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('m.close')}
            className="w-11 h-11 -mr-2 text-mute text-xl flex items-center justify-center"
          >
            ×
          </button>
        </div>

        <div className="px-5 py-2.5 bg-paper border-b border-shade shrink-0 flex flex-col gap-1">
          {target.word && (
            <span className="self-start px-2 py-0.5 rounded-full bg-accent-soft text-accent text-xs font-medium">
              {target.word}
            </span>
          )}
          <p className="font-serif text-[15px] leading-relaxed text-ink line-clamp-2">{target.line.text}</p>
        </div>

        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-5 py-3 flex flex-col gap-3">
          {!ready ? (
            <p className="rounded-xl bg-shade px-4 py-3 text-sm text-mute leading-relaxed">{t('tutor.noAi')}</p>
          ) : msgs.length === 0 ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-mute">{t('tutor.emptyHint')}</p>
              {quickPrompts.map(q => (
                <button
                  key={q}
                  type="button"
                  onClick={() => { void sendQuestion(q); }}
                  className="min-h-[44px] text-left px-3.5 py-2.5 rounded-xl bg-paper border border-shade text-sm text-ink"
                >
                  {q}
                </button>
              ))}
            </div>
          ) : (
            msgs.map(m => {
              const st = saveStates[m.id] ?? 'idle';
              const isUser = m.role === 'user';
              return (
                <div key={m.id} className={`flex flex-col gap-1 ${isUser ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-[14px] leading-relaxed whitespace-pre-wrap break-words ${
                      isUser ? 'bg-ink text-inverse rounded-br-sm' : 'bg-shade text-ink rounded-bl-sm'
                    }`}
                  >
                    {m.content || (m.streaming ? '…' : '')}
                  </div>
                  {!isUser && !m.streaming && m.content.trim() && (
                    target.generated ? (
                      <span className="text-xs text-mute pl-1">{t('tutor.saveCardUnavailable')}</span>
                    ) : (
                      <button
                        type="button"
                        disabled={st === 'saving' || st === 'saved'}
                        onClick={() => { void handleSaveNote(m); }}
                        className={`min-h-[36px] px-2.5 rounded-lg text-xs font-medium ${
                          st === 'saved' ? 'text-accent' : 'text-mute active:bg-shade'
                        }`}
                      >
                        {st === 'saving' ? t('tutor.savingCard')
                          : st === 'saved' ? `✓ ${t('tutor.savedToCard')}`
                          : st === 'fail' ? t('tutor.saveCardFail')
                          : `＋ ${t('tutor.saveToCard')}`}
                      </button>
                    )
                  )}
                </div>
              );
            })
          )}
          {error && (
            <p role="alert" className="rounded-xl bg-accent-soft px-3.5 py-2.5 text-xs text-accent leading-relaxed">
              {error}
            </p>
          )}
        </div>

        <div className="px-4 pt-2.5 pb-[max(16px,env(safe-area-inset-bottom))] border-t border-shade bg-page shrink-0 flex items-center gap-2">
          <input
            type="text"
            value={draft}
            disabled={!ready}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && !busy && draft.trim()) {
                e.preventDefault();
                void sendQuestion(draft);
              }
            }}
            placeholder={t('tutor.placeholder')}
            className="flex-1 min-w-0 min-h-[44px] rounded-xl bg-shade px-3.5 text-[15px] text-ink placeholder:text-mute focus:outline-none disabled:opacity-50"
          />
          {busy ? (
            <button
              type="button"
              onClick={stopStream}
              className="min-h-[44px] px-4 rounded-xl bg-ink text-inverse text-sm font-medium shrink-0"
            >
              {t('tutor.stop')}
            </button>
          ) : (
            <button
              type="button"
              disabled={!ready || !draft.trim()}
              onClick={() => { void sendQuestion(draft); }}
              className="min-h-[44px] px-4 rounded-xl bg-accent text-white text-sm font-semibold shrink-0 disabled:opacity-40"
            >
              {t('tutor.send')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
