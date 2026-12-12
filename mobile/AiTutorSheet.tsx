// 手机端句子旁 AI 追问底部抽屉的外观（B1.3）：逻辑在 hooks/useAiTutor.ts（与电脑抽屉共用），这里只管样子、返回键关闭、单行输入。
import React from 'react';
import { useAiTutor, type TutorTarget } from '../hooks/useAiTutor';
import { useT } from '../utils/i18n';
import { useBackClose } from './backClose';

export type MobileTutorTarget = TutorTarget;

export const AiTutorSheet: React.FC<{
  target: MobileTutorTarget;
  onClose: () => void;
}> = ({ target, onClose }) => {
  const t = useT();
  const {
    ready, msgs, draft, setDraft, busy, error, saveStates, listRef, quickPrompts, turnCount, maxTurns,
    stopStream, handleClose, sendQuestion, saveNote,
  } = useAiTutor(target, onClose);

  useBackClose(true, handleClose);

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
            {t('tutor.turns', { n: turnCount, max: maxTurns })}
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
                        onClick={() => { void saveNote(m); }}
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
