// 桌面端句子旁流式 AI 追问抽屉（B1.3）：快档流式回复、最多 6 轮、关窗/切句即刻 abort、支持「记到这张卡」。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookmarkCheck, BookmarkPlus, Loader2, Send, Square, Trash2, X } from 'lucide-react';
import type { Subtitle } from '../types';
import { Btn, Stamp } from './ui';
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

type Msg = TutorTurn & { id: string; streaming?: boolean };
type SaveState = 'idle' | 'saving' | 'saved' | 'fail';

const AiTutorDrawer: React.FC<{
  target: TutorTarget;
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

  const handleClose = useCallback(() => {
    stopStream();
    onClose();
  }, [stopStream, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [handleClose]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, error]);

  const sendQuestion = useCallback(async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || !ready) return;
    stopStream();

    // Keep only complete (user, assistant) pairs, preserving original Msg.id so prior saveStates stay intact.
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
      className="fixed inset-0 z-50 flex justify-end bg-black/25 fade-in"
      onMouseDown={handleClose}
      onKeyDown={e => e.stopPropagation()}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={t('tutor.title')}
        data-tutor-drawer
        onMouseDown={e => e.stopPropagation()}
        className="w-full max-w-[420px] h-full bg-page border-l border-line shadow-lift flex flex-col"
      >
        <header className="px-4 py-3 border-b border-line flex items-center gap-2 shrink-0">
          <h3 className="text-[15px] font-semibold text-ink">{t('tutor.title')}</h3>
          <Stamp tone="shade">{t('tutor.turns', { n: turnCount, max: MAX_TUTOR_TURNS })}</Stamp>
          <div className="flex-1" />
          {msgs.length > 0 && (
            <Btn square size="sm" flat onClick={() => { stopStream(); setMsgs([]); setError(null); }} title={t('tutor.clear')} aria-label={t('tutor.clear')}>
              <Trash2 size={15} />
            </Btn>
          )}
          <Btn square size="sm" flat onClick={handleClose} title={t('common.close')} aria-label={t('common.close')}>
            <X size={16} />
          </Btn>
        </header>

        <div className="px-4 py-2.5 border-b border-line bg-paper shrink-0 flex flex-col gap-1.5">
          {target.word && (
            <div>
              <Stamp tone="accent-soft">{target.word}</Stamp>
            </div>
          )}
          <p className="font-serif text-[15px] leading-relaxed text-ink line-clamp-3">{target.line.text}</p>
        </div>

        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-3">
          {!ready ? (
            <p className="rounded-xl bg-shade px-3.5 py-3 text-sm text-mute leading-relaxed">{t('tutor.noAi')}</p>
          ) : msgs.length === 0 ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-mute">{t('tutor.emptyHint')}</p>
              <div className="flex flex-col gap-1.5">
                {quickPrompts.map(q => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => { void sendQuestion(q); }}
                    className="press text-left px-3 py-2 rounded-xl border border-line bg-paper hover:bg-shade text-sm text-ink transition-colors"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            msgs.map(m => {
              const st = saveStates[m.id] ?? 'idle';
              const isUser = m.role === 'user';
              return (
                <div key={m.id} className={`flex flex-col gap-1 ${isUser ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`max-w-[90%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                      isUser ? 'bg-ink text-inverse rounded-br-sm' : 'bg-shade text-ink rounded-bl-sm'
                    }`}
                  >
                    {m.content || (m.streaming && <Loader2 size={15} className="animate-spin text-mute" />)}
                  </div>
                  {!isUser && !m.streaming && m.content.trim() && (
                    <div className="flex items-center gap-2 pl-1">
                      {target.generated ? (
                        <span className="text-xs text-mute">{t('tutor.saveCardUnavailable')}</span>
                      ) : (
                        <button
                          type="button"
                          disabled={st === 'saving' || st === 'saved'}
                          onClick={() => { void handleSaveNote(m); }}
                          className={`inline-flex items-center gap-1 text-xs py-0.5 px-1.5 rounded-md transition-colors ${
                            st === 'saved' ? 'text-accent font-medium' : 'text-mute hover:text-ink hover:bg-shade'
                          }`}
                        >
                          {st === 'saved' ? <BookmarkCheck size={13} /> : <BookmarkPlus size={13} />}
                          <span>
                            {st === 'saving' ? t('tutor.savingCard')
                              : st === 'saved' ? t('tutor.savedToCard')
                              : st === 'fail' ? t('tutor.saveCardFail')
                              : t('tutor.saveToCard')}
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
          {error && (
            <div className="rounded-xl bg-accent-soft px-3.5 py-2.5 text-xs text-accent leading-relaxed">
              {error}
            </div>
          )}
        </div>

        <footer className="p-3 border-t border-line bg-page shrink-0 flex items-end gap-2">
          <textarea
            value={draft}
            disabled={!ready}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (!busy && draft.trim()) void sendQuestion(draft);
              }
            }}
            rows={2}
            placeholder={t('tutor.placeholder')}
            className="flex-1 min-w-0 rounded-xl border border-line bg-shade px-3 py-2 text-sm text-ink placeholder:text-mute focus:outline-none focus:border-accent resize-none disabled:opacity-50"
          />
          {busy ? (
            <Btn tone="ink" onClick={stopStream} aria-label={t('tutor.stop')} title={t('tutor.stop')}>
              <Square size={14} /> {t('tutor.stop')}
            </Btn>
          ) : (
            <Btn tone="accent" disabled={!ready || !draft.trim()} onClick={() => { void sendQuestion(draft); }} aria-label={t('tutor.send')}>
              <Send size={14} />
            </Btn>
          )}
        </footer>
      </aside>
    </div>
  );
};

export default AiTutorDrawer;
