// 开口练单卡键盘交互 hook（照 hooks/useReviewKeys.ts 模式收口）：
// - Esc 随时退出；
// - 题面：打字框内回车交卷、空格照常打字；非打字框空格开录、回车默念看答案、Q 听上一句；
// - 录音中：空格 / 回车结束录音；
// - 翻面：1–4 自评、R 原声、P 我的录音、S 遮住再说、E AI 点评。
import { useEffect, useRef } from 'react';
import type { DrillRating } from '../utils/speakDrill/contract';

export type DrillKeyPhase = 'ask' | 'rec' | 'recAgain' | 'flip';

export interface UseDrillKeysOptions {
  phase: DrillKeyPhase;
  typing: boolean;
  hasPrev: boolean;
  hasMyAudio: boolean;
  canAskAi: boolean;
  onStartVoice: () => void;
  onStopVoice: () => void;
  onFlipFromFront: () => void;
  onPlayPrev: () => void;
  onPlayOriginal: () => void;
  onPlayMine: () => void;
  onCoverAgain: () => void;
  onAskAi: () => void;
  onRate: (r: DrillRating) => void;
  onExit: () => void;
}

export function useDrillKeys(opts: UseDrillKeysOptions) {
  const ref = useRef(opts);
  ref.current = opts;

  useEffect(() => {
    const consume = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.repeat) return;
      const cur = ref.current;

      if (e.key === 'Escape') {
        consume(e);
        cur.onExit();
        return;
      }

      const inField = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;

      if (cur.phase === 'ask') {
        if (inField) {
          if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
            consume(e);
            cur.onFlipFromFront();
          }
          return;
        }
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === ' ') {
          consume(e);
          if (!cur.typing) cur.onStartVoice();
        } else if (e.key === 'Enter') {
          consume(e);
          cur.onFlipFromFront();
        } else if ((e.key === 'q' || e.key === 'Q') && cur.hasPrev) {
          consume(e);
          cur.onPlayPrev();
        }
        return;
      }

      if (cur.phase === 'rec' || cur.phase === 'recAgain') {
        if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key === ' ' || e.key === 'Enter')) {
          consume(e);
          cur.onStopVoice();
        }
        return;
      }

      if (cur.phase === 'flip') {
        if (inField || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4') {
          consume(e);
          cur.onRate(Number(e.key) as DrillRating);
          return;
        }
        const k = e.key.toLowerCase();
        if (k === 'r') {
          consume(e);
          cur.onPlayOriginal();
        } else if (k === 'p' && cur.hasMyAudio) {
          consume(e);
          cur.onPlayMine();
        } else if (k === 's') {
          consume(e);
          cur.onCoverAgain();
        } else if (k === 'e' && cur.canAskAi) {
          consume(e);
          cur.onAskAi();
        }
      }
    };

    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
