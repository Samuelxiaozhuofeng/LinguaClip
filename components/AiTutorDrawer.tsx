// 桌面端句子旁 AI 追问右侧抽屉的外观（B1.3）：逻辑在 hooks/useAiTutor.ts（与手机抽屉共用），这里只管样子、Esc 关闭、多行输入。
import React, { useEffect } from 'react';
import { BookmarkCheck, BookmarkPlus, Loader2, Send, Square, Trash2, X } from 'lucide-react';
import { Btn, Stamp } from './ui';
import { useAiTutor, type TutorTarget } from '../hooks/useAiTutor';
import { useT } from '../utils/i18n';

export type { TutorTarget };

const AiTutorDrawer: React.FC<{
  target: TutorTarget;
  onClose: () => void;
}> = ({ target, onClose }) => {
  const t = useT();
  const {
    ready, msgs, draft, setDraft, busy, error, saveStates, listRef, quickPrompts, turnCount, maxTurns,
    stopStream, handleClose, clearChat, sendQuestion, saveNote,
  } = useAiTutor(target, onClose);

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
          <Stamp tone="shade">{t('tutor.turns', { n: turnCount, max: maxTurns })}</Stamp>
          <div className="flex-1" />
          {msgs.length > 0 && (
            <Btn square size="sm" flat onClick={clearChat} title={t('tutor.clear')} aria-label={t('tutor.clear')}>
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
                          onClick={() => { void saveNote(m); }}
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
