// 「写一句」题目的快捷键一处判定（docs/expr-write.md「反馈」快捷键）：独立浮层与今天复习混排共用。
// 输入法组字一律不管；作答框 Enter 提交；批改后 Enter = 下一题（任何按钮上也一样，追问框和浮卡里除外）；R = 再练；
// Esc 分层：浮卡（自己处理）→ 追问 → 再练 → 关浮层 / 退出复习；按住不放的连发只吞掉，不会一路关到退出。
// 'hold' = swallow and do nothing (Esc held down: one press closes one layer, never the whole session).
export type ExprKeyAction = 'submit' | 'submitRetry' | 'next' | 'retry' | 'closeAsk' | 'leaveRetry' | 'quit' | 'hold' | null;
export type ExprKeyState = {
  phase: 'write' | 'checking' | 'graded' | 'noAi' | 'failed' | null; // the first answer's phase (null = no item)
  retry: 'write' | 'checking' | 'graded' | 'failed' | 'noAi' | null; // the extra try, when open
  canRetry: boolean; // a retry setting exists and the one extra try is not used yet
  askOpen: boolean;
};
type KeyLike = {
  key: string; code?: string; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean;
  isComposing?: boolean; keyCode?: number; repeat?: boolean; target: EventTarget | null;
};

const within = (t: EventTarget | null, sel: string) =>
  !!t && typeof (t as Element).closest === 'function' && !!(t as Element).closest(sel);
export const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el || typeof el !== 'object') return false;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT') return !/^(checkbox|radio|button|submit|reset|range)$/i.test(String((el as HTMLInputElement).type ?? 'text'));
  return tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
};

export function exprKeyAction(e: KeyLike, s: ExprKeyState): ExprKeyAction {
  if (e.isComposing || e.keyCode === 229 || !s.phase) return null; // an input method is composing
  if (within(e.target, '[data-ew-popover]')) return null; // the pick card handles its own keys (Esc closes it)
  const typing = isTyping(e.target);
  const inAsk = within(e.target, '[data-ew-ask]');
  const mod = !!(e.metaKey || e.ctrlKey || e.altKey);
  if (e.key === 'Escape') {
    if (e.repeat) return 'hold';
    if (s.askOpen) return 'closeAsk';
    if (s.retry) return 'leaveRetry';
    return 'quit';
  }
  if (inAsk) return null; // the follow-up box: its own Enter (send), letters are text
  if (e.key === 'Enter' && !e.shiftKey && !mod) {
    if (s.retry) {
      if (s.retry === 'graded') return typing ? null : 'next';
      return typing && e.target && (e.target as HTMLElement).tagName === 'TEXTAREA' && s.retry !== 'checking' ? 'submitRetry' : null;
    }
    if (s.phase === 'graded') return typing ? null : 'next';
    return typing && (e.target as HTMLElement).tagName === 'TEXTAREA' && s.phase !== 'checking' ? 'submit' : null;
  }
  const isR = e.key === 'r' || e.key === 'R' || e.code === 'KeyR';
  if (isR && !mod && !e.shiftKey && !typing && s.phase === 'graded' && !s.retry && s.canRetry) return 'retry';
  return null;
}
