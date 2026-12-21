// 看剧页快捷键分发（docs/watch.md & docs/relisten.md）：统一处理 Esc 层级、普通看剧快捷键与回听模式快捷键切换。
import { useEffect, useRef } from 'react';
import type { Subtitle } from '../types';
import { lineKey, loose, matches } from '../utils/shortcuts';
import { maskShowing, setPeek, togglePeek } from '../utils/subtitleMask';
import type { WatchSubs } from '../utils/storage';
import { listenHost, listenSel, sendListen } from './useListenSel';
import { micLive } from '../utils/micLive';
import { markHelper, type MarkHelperKeys } from './markHelperHost';

// The lookup card's listen strip keys (docs/relisten.md); only ever asked while the card is open.
// Busy (an Anki clip) or the mic on: the key is swallowed and nothing happens (no sound, no range change).
const listenAct = (e: KeyboardEvent): (() => void) | null => {
  const act = listenKey(e);
  return act && (listenHost().busy() || micLive()) ? () => {} : act;
};
const listenKey = (e: KeyboardEvent): (() => void) | null => {
  if (matches(e, 'watch.listenAgain')) return () => sendListen('again');
  if (matches(e, 'watch.listenLoop')) return () => sendListen('loop');
  const wide = matches(e, 'watch.listenWider') ? 'left' : matches(e, 'watch.listenWiderR') ? 'right' : null;
  if (wide) return () => { if (listenSel.widen(wide)) sendListen('range'); };
  const cut = matches(e, 'watch.listenNarrow') ? 'left' : matches(e, 'watch.listenNarrowR') ? 'right' : null;
  if (cut) return () => { if (listenSel.narrow(cut)) sendListen('range'); };
  return null;
};

import { nativeKey } from '../utils/markHelperPanel';
export { nativeKey }; // Enter / Space on a [data-native-keys] button press it natively (utils/markHelperPanel.ts)

type KeyEv = Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey' | 'repeat'>;
const noop = () => {};
// A replay helper panel open: the act its keys take, or null for the replay keys below. A held Enter (repeat) is eaten:
// the first press may close the panel (回到回听) and its repeats must not land on 懂了.
export function helperKeyAct(e: KeyEv, helper: MarkHelperKeys | null, defOpen: boolean): (() => void) | null {
  if (!helper) return null;
  const play = matches(e as KeyboardEvent, 'watch.replay') || matches(e as KeyboardEvent, 'watch.play');
  if (defOpen) return helper.holdsMain && play ? noop : null;
  if (matches(e as KeyboardEvent, 'watch.drillNext')) return e.repeat ? noop : helper.enter;
  if (play) return helper.replay;
  if ((['watch.peek', 'watch.drillShow', 'watch.markUnaid', 'watch.loop'] as const).some(a => matches(e as KeyboardEvent, a))) return noop;
  return null;
}
// 懂了 only on a fresh press, never a held key's repeat.
export const understoodKey = (e: KeyEv, defOpen: boolean) => !defOpen && !e.repeat && matches(e as KeyboardEvent, 'watch.drillNext');

export interface WatchKeysParams {
  blocked: boolean; // drill / tutorTarget / editIndex / turn.open
  recording: boolean;
  summary: boolean;
  defOpen: boolean;
  listOpen: boolean;
  full: boolean;
  videoId: string;
  subs: WatchSubs;
  shown: Subtitle | null;
  target: Subtitle | null;
  ankiReady: boolean;
  tutorReady: boolean;
  hasSnap: boolean;
  hasMarks: boolean;
  markReplayActive: boolean;
  markReplayEnded: boolean;
  markReplayCanUnaid: boolean;
  segEndOpen?: boolean;
  segMarkCount?: number;
  onCloseSegEnd?: () => void;
  onSegNext?: () => void;
  onSegReplayMarks?: () => void;
  onCloseLookup: () => void;
  onCloseReplayEnd: () => void;
  onCloseList: () => void;
  onExitMarkReplay: () => void;
  onCloseSummary: () => void;
  onToggleFull: () => void;
  // Normal watch actions
  onReplay: () => void;
  onToggleLoop: () => void;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onMarkCurrent: () => void;
  onMarkPrev: () => void;
  onToggleList: () => void;
  onStartMarkReplay: () => void;
  onToggleAutoPause: () => void;
  onCycleSubs: () => void;
  onRevealWatchLine: (lineId: number) => void;
  onToAnki: () => void;
  onSnap: () => void;
  onOpenTutor: () => void;
  // Mark replay actions
  onReplayPlay: () => void;
  onReplayAgain: () => void;
  onReplayPrev: () => void;
  onReplayNext: () => void;
  onReplayUnderstood: () => void;
  onReplayReveal: () => void;
  onReplayUnaid: () => void;
  onReplayLoop: () => void;
}

export function useWatchKeys(params: WatchKeysParams) {
  const ref = useRef(params);
  ref.current = params;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const p = ref.current;
      if (e.isComposing || e.keyCode === 229 || p.blocked) return;
      // Esc with the lookup card open closes the card first, wherever the focus is (an input or a panel's button).
      if (p.defOpen && loose(e, 'watch.close')) { e.preventDefault(); p.onCloseLookup(); return; }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (nativeKey(e)) return;

      // Esc 层级：查词卡 → 回听求助面板（听写 / 拆开教我 / 跟读）→ 回听结束小卡 → 侧栏 → 段末小卡 → 退出回听 → 看完小结 → 全屏；从不退出页面。
      const helper = p.markReplayActive ? markHelper.get() : null;
      if (loose(e, 'watch.close')) {
        if (p.defOpen || helper || p.markReplayEnded || p.listOpen || p.segEndOpen || p.markReplayActive || p.summary || p.full) {
          e.preventDefault();
        }
        if (p.defOpen) p.onCloseLookup();
        else if (helper) helper.close();
        else if (p.markReplayEnded) p.onCloseReplayEnd();
        else if (p.listOpen) p.onCloseList();
        else if (p.segEndOpen) p.onCloseSegEnd?.();
        else if (p.markReplayActive) p.onExitMarkReplay();
        else if (p.summary) p.onCloseSummary();
        else if (p.full) p.onToggleFull();
        return;
      }

      // Card open: the strip's keys first; card closed, they do nothing (⇧← never falls to the previous line).
      const listen = p.defOpen ? listenAct(e) : null;
      if (listen) { e.preventDefault(); listen(); return; }

      if (p.summary || p.recording) return;

      // 段末小卡开着：焦点不在按钮上时 ↵/空格 = 下一段；R = 回听本段标记（N=0 吞掉）；←/→/⇧空格 吞掉。
      if (p.segEndOpen && !p.markReplayActive && !p.defOpen) {
        if (matches(e, 'watch.markReplay')) {
          e.preventDefault();
          if ((p.segMarkCount ?? 0) > 0) p.onSegReplayMarks?.();
          return;
        }
        if (matches(e, 'watch.replay') || lineKey(e, 'prev') || lineKey(e, 'next')) {
          e.preventDefault();
          return;
        }
        if ((e.code === 'Enter' || e.code === 'NumpadEnter' || matches(e, 'watch.play')) && !e.altKey && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          if (!e.repeat) p.onSegNext?.();
          return;
        }
      }

      if (p.markReplayActive) {
        if (p.markReplayEnded) return;
        if (helper?.busy?.()) { e.preventDefault(); return; } // shadowing records: nothing moves or plays the replay
        // A helper panel open: Enter / play keys are its; reveal, unaided replay and loop do nothing meanwhile.
        let act = helperKeyAct(e, helper, p.defOpen);
        if (act) { e.preventDefault(); act(); return; }
        if (matches(e, 'watch.replay')) act = p.onReplayAgain;
        else if (matches(e, 'watch.loop') && !p.defOpen) act = p.onReplayLoop;
        else if (matches(e, 'watch.play')) act = p.onReplayPlay;
        else if (lineKey(e, 'prev')) act = p.onReplayPrev;
        else if (lineKey(e, 'next')) act = p.onReplayNext;
        else if (understoodKey(e, p.defOpen)) act = p.onReplayUnderstood;
        else if (matches(e, 'watch.peek') || matches(e, 'watch.drillShow')) act = p.onReplayReveal;
        else if (matches(e, 'watch.markUnaid') && p.markReplayCanUnaid && !p.defOpen) act = p.onReplayUnaid;
        else if (matches(e, 'watch.list')) act = p.onToggleList;
        else if (matches(e, 'watch.full')) act = p.onToggleFull;
        if (!act) return;
        e.preventDefault();
        act();
        return;
      }

      let act: (() => void) | null = null;
      if (matches(e, 'watch.replay')) act = p.onReplay;
      else if (matches(e, 'watch.loop') && !p.defOpen) act = p.onToggleLoop;
      else if (matches(e, 'watch.play')) act = p.onTogglePlay;
      else if (lineKey(e, 'prev')) act = p.onPrev;
      else if (lineKey(e, 'next')) act = p.onNext;
      else if (matches(e, 'watch.save')) act = p.onMarkCurrent;
      else if (matches(e, 'watch.markPrev')) act = p.onMarkPrev;
      else if (matches(e, 'watch.list')) act = p.onToggleList;
      else if (matches(e, 'watch.markReplay') && p.hasMarks && !p.defOpen) act = p.onStartMarkReplay;
      else if (matches(e, 'watch.autoPause')) act = p.onToggleAutoPause;
      else if (matches(e, 'watch.subs')) act = p.onCycleSubs;
      else if (matches(e, 'watch.peek') && (p.subs !== 'show' ? !!p.shown : maskShowing(p.videoId, true))) {
        act = () => {
          if (p.subs === 'show') return togglePeek();
          p.onRevealWatchLine(p.shown!.id);
          if (maskShowing(p.videoId, true)) setPeek(true);
        };
      } else if (matches(e, 'watch.full')) act = p.onToggleFull;
      else if (matches(e, 'watch.anki') && p.ankiReady) act = p.onToAnki;
      else if (matches(e, 'watch.snap') && p.hasSnap && !p.defOpen && !e.repeat) act = p.onSnap;
      else if (matches(e, 'watch.tutor') && p.tutorReady && p.target && !p.defOpen) act = p.onOpenTutor;
      if (!act) return;
      e.preventDefault();
      act();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
