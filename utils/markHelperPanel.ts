// 回听求助面板「归谁」（docs/relisten.md 2b）：面板记住打开时的标记 id，渲染时同步核对——换条 / 队列放完 = 当场不渲染、不发请求，
// 拆开教我在切回先盲听时也收起（不继续显示答案）。纯逻辑，test-mark-panel.mjs 管。
export type HelperPanel = 'dict' | 'shadow' | 'breakdown';
export type PanelOpen = { which: HelperPanel; id: string };

export function livePanel(open: PanelOpen | null, at: { id: string; ended: boolean; showingSubs: boolean }): HelperPanel | null {
  if (!open || at.ended || open.id !== at.id) return null;
  if (open.which === 'breakdown' && !at.showingSubs) return null;
  return open.which;
}

// 同一行里字幕、跟读面板等兄弟节点的 key：不同前缀，换条时各自整份重来，绝不互相顶替。
export const panelKey = (kind: 'line' | 'shadow' | 'dict' | 'breakdown', id: string) => `${kind}:${id}`;

// 面板里鼠标点过的按钮不留焦点（之后空格仍是「放这一句」，不会去按那个按钮）；键盘触发的 click 没有 detail：
// 按钮自己的 onClick（含 ui.tsx Btn）会无条件 blur，这里在面板根上（冒泡在后）把焦点还给它，Tab 用户连按回车仍按这个按钮、不会落到「懂了」。
export const blurAfterMouse = (e: { detail: number; target: EventTarget | null }) => {
  const btn = (e.target as Partial<Element> | null)?.closest?.('button') as (HTMLElement & { disabled?: boolean; isConnected?: boolean }) | null | undefined;
  if (!btn) return;
  if (e.detail > 0) btn.blur();
  else if (btn.isConnected !== false && !btn.disabled) btn.focus?.();
};

// Enter / Space on a button inside [data-native-keys] (a replay helper button reached by Tab, anything in the 拆开教我 /
// replay shadowing panels, the review listening card) press that button natively; the page's keys stay out. Esc and other keys untouched.
export const nativeKey = (e: Pick<KeyboardEvent, 'key' | 'target'>): boolean => {
  if (e.key !== 'Enter' && e.key !== ' ') return false;
  const el = e.target as Partial<Element> | null;
  return typeof el?.closest === 'function' && el.closest('[data-native-keys]') !== null;
};
