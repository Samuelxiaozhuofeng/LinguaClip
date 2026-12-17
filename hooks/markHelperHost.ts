// 回听里正开着的求助面板（听写 / 拆开教我 / 跟读，同一时刻只有一个）给看剧快捷键的口子：模块内一份，不经 WatchPage 传 props（docs/relisten.md 2b）。
export interface MarkHelperKeys {
  close: () => void;  // Esc：查词卡之后、回听结束小卡之前
  enter: () => void;  // 回车（watch.drillNext）
  replay: () => void; // 空格 / ⇧空格：放这一句给面板用
  busy?: () => boolean; // 跟读录音中：除 Esc 外的回听快捷键一律吃掉（不换条、不开播）
  holdsMain?: boolean;  // 拆开教我：查词卡开着时空格 / 重播也不开主视频
}

let current: MarkHelperKeys | null = null;

export const markHelper = {
  open: () => current !== null,
  get: () => current,
  // Returns the unregister; only clears when it is still the one registered.
  register(keys: MarkHelperKeys): () => void {
    current = keys;
    return () => { if (current === keys) current = null; };
  },
};
