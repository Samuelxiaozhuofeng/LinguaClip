// 看剧「看完」状态（docs/stats.md「桌面学习页」）：自然放完或主动点「看完了」= 结束这集的续看（本机展示偏好），
// 小结里可撤销；「从头再看」或正常开播 = 重看，自动撤掉。中途退出（比如 18/20）不算看完。
// 小结里另有一行低调的「保留原声，释放空间…」（docs/keep-audio.md §6）：记下请求、退出播放器，回到学习页再开对话框。
import React, { useCallback, useState } from 'react';
import { useT } from '../utils/i18n';
import { isWatchDone, setWatchDone } from '../utils/homeShelfPrefs';
import { askKeepRelease } from '../utils/keepReleaseAsk';

export function useWatchDone(videoId: string, say: (text: string) => void, onRelease?: () => void) {
  const t = useT();
  const [done, setDone] = useState(() => isWatchDone(videoId));
  const mark = useCallback((on: boolean) => {
    if (isWatchDone(videoId) !== on) setWatchDone(videoId, on);
    setDone(on);
  }, [videoId]);
  const undoView = done || onRelease ? (
    <div className="mb-3 flex flex-wrap justify-end gap-x-4 gap-y-1">
      {onRelease && (
        <button type="button" data-watch-keep-release onClick={() => { askKeepRelease(videoId); onRelease(); }}
          className="text-xs text-mute hover:text-ink underline-offset-4 hover:underline">
          {t('keepRel.summaryLink')}
        </button>
      )}
      {done && (
        <button type="button" data-watch-undo-done onClick={() => { mark(false); say(t('shelf.toastUnfinished')); }}
          className="text-xs text-mute hover:text-ink underline-offset-4 hover:underline">
          {t('watch.undoDone')}
        </button>
      )}
    </div>
  ) : null;
  return { done, mark, undoView };
}

/** Where a standalone replay goes back to: its label on the top bar and on the end card. */
export const replayBackKeys = (back: 'home' | 'library' | undefined) => back === undefined ? null
  : back === 'library'
    ? { bar: 'watch.replayBackLibrary', end: 'watch.replayEndDoneLibrary' } as const
    : { bar: 'watch.replayBackHome', end: 'watch.replayEndDoneHome' } as const;
