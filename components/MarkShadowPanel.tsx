// 回听里给当前标记句单独起的一份三步跟读（docs/relisten.md 2b「跟读」）：跟跟读开关走、不打分；原声走回听自己的放这句（曝光断开、busy 拒放），
// 开麦前停主视频；自己的录音和查词卡 / 主视频一次只响一个（hooks/markShadowGuard.ts）；录音中回听按钮全禁用（经 onRecording 报给回听栏），快捷键也不落到回听上（markHelperHost 的 busy）。
import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { Subtitle } from '../types';
import type { DictLang } from '../utils/dictionary';
import { useT } from '../utils/i18n';
import { ShadowingBar } from './ShadowingBar';
import { useShadowing } from '../hooks/useShadowing';
import { markHelper } from '../hooks/markHelperHost';
import { useListenSel } from '../hooks/useListenSel';
import { bindShadowHush, shadowPauseMain } from '../hooks/markShadowGuard';
import { blurAfterMouse } from '../utils/markHelperPanel';

const MarkShadowPanel: React.FC<{
  line: Subtitle; lang: DictLang; playing: boolean; busy: boolean;
  pauseMain: () => void; playOriginal: () => void;
  onRecording: (on: boolean) => void; onClose: () => void; onEnter: () => void;
}> = ({ line, lang, playing, busy, pauseMain, playOriginal, onRecording, onClose, onEnter }) => {
  const t = useT();
  const cardOpen = useListenSel().open;
  const shadow = useShadowing({
    line, lang, playing, blocked: busy || cardOpen, gapBlocked: true, shortcutId: 'watch.shadow',
    onPauseMain: shadowPauseMain(pauseMain), onPlayOriginal: playOriginal,
  });
  const stopMine = useRef(shadow.stopMine);
  stopMine.current = shadow.stopMine;
  useEffect(() => bindShadowHush(() => stopMine.current()), []);
  const recording = shadow.phase === 'recording';
  useEffect(() => { onRecording(recording); }, [recording]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onRecording(false), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (busy && recording) void shadow.cancelRec(); }, [busy, recording]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (busy) stopMine.current(); }, [busy]); // Anki 录音占着：自己的录音也当场停

  const live = useRef({ onClose, onEnter, shadow });
  live.current = { onClose, onEnter, shadow };
  useEffect(() => markHelper.register({
    close: () => live.current.onClose(),
    enter: () => live.current.onEnter(),
    replay: () => live.current.shadow.playOriginal(),
    busy: () => live.current.shadow.phase === 'recording',
  }), []);

  return (
    <div data-mark-shadow data-native-keys onClick={blurAfterMouse} className="w-full max-w-2xl flex items-start gap-1.5">
      {/* Anki 录音占着：inert 让鼠标、Tab 与回车 / 空格都进不来（不能开麦、放自己的录音、停主视频），已聚焦的按钮也被移走焦点 */}
      <div inert={busy} className={`flex-1 min-w-0 ${busy ? 'pointer-events-none opacity-50' : ''}`}>
        <ShadowingBar shadow={shadow} variant="cinema" noGap />
      </div>
      <button
        type="button"
        data-native-keys
        onClick={e => { e.currentTarget.blur(); onClose(); }}
        aria-label={t('watch.shadowClose')}
        title={t('watch.shadowClose')}
        className="press shrink-0 mt-1 w-8 h-8 rounded-full bg-black/65 text-white/85 hover:bg-black/80 flex items-center justify-center"
      >
        <X size={15} />
      </button>
    </div>
  );
};

export default MarkShadowPanel;
