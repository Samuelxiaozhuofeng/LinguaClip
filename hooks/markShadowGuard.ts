// 回听里的跟读「听自己的录音」和别的声音一次只响一个（docs/relisten.md 2b「跟读」）：查词卡打开或卡的小播放器出声、
// 主视频接管（回听换条 / 重播 / 开播、拆开教我放原声都先 yieldToMain）时当场停掉自己的录音；自己的录音要放前先让卡停声（卡留着）。
// 不靠 React：MarkShadowPanel 挂载时 bind，test-mark-panel.mjs 直接测。
import { listenHost, listenSel, onCardSound, onListenSel, onYieldToMain, sendListen } from './useListenSel';

export function bindShadowHush(stopMine: () => void): () => void {
  let wasOpen = listenSel.get().open;
  const offSel = onListenSel(() => {
    const open = listenSel.get().open;
    if (open && !wasOpen) stopMine();
    wasOpen = open;
  });
  const offSound = onCardSound(stopMine);
  const offYield = onYieldToMain(stopMine);
  return () => { offSel(); offSound(); offYield(); };
}

// 别的声音（拆开教我的块发音）迟到时：查词卡开着或 Anki 正在录，就不出声。
export const cardHoldsSound = () => listenSel.get().open || listenHost().busy();

// 跟读开麦 / 放自己的录音前的「停主视频」：先让查词卡的小播放器停声（release 不关卡），再停回听。
export const shadowPauseMain = (pauseMain: () => void) => () => { sendListen('release'); pauseMain(); };
