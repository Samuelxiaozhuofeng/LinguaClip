// 看剧「看完」状态（docs/stats.md「桌面学习页」）：自然放完或主动点「看完了」= 结束这集的续看（本机展示偏好），
// 小结里可撤销；「从头再看」或正常开播 = 重看，自动撤掉。中途退出（比如 18/20）不算看完。
import React, { useCallback, useState } from 'react';
import { useT } from '../utils/i18n';
import { isWatchDone, setWatchDone } from '../utils/homeShelfPrefs';

export function useWatchDone(videoId: string, say: (text: string) => void) {
  const t = useT();
  const [done, setDone] = useState(() => isWatchDone(videoId));
  const mark = useCallback((on: boolean) => {
    if (isWatchDone(videoId) !== on) setWatchDone(videoId, on);
    setDone(on);
  }, [videoId]);
  const undoView = done ? (
    <div className="mb-3 flex justify-end">
      <button type="button" data-watch-undo-done onClick={() => { mark(false); say(t('shelf.toastUnfinished')); }}
        className="text-xs text-mute hover:text-ink underline-offset-4 hover:underline">
        {t('watch.undoDone')}
      </button>
    </div>
  ) : null;
  return { done, mark, undoView };
}

/** Where a standalone replay goes back to: its label on the top bar and on the end card. */
export const replayBackKeys = (back: 'home' | 'library' | undefined) => back === undefined ? null
  : back === 'library'
    ? { bar: 'watch.replayBackLibrary', end: 'watch.replayEndDoneLibrary' } as const
    : { bar: 'watch.replayBackHome', end: 'watch.replayEndDoneHome' } as const;
