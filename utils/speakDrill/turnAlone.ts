// 「独立开口用到」的唯一判定（B 的本轮小结与 C 的长期排期共用）；单独成文件，让数据层不必拖进录音 / 分词那一串。
import type { TurnAttempt } from './turnSession';

// Spoken on one's own: by voice, no hint, no reference / full target seen first, and the user confirmed using it.
export const spokeAlone = (a: TurnAttempt) =>
  a.way === 'spoken' && a.hintLevel === 0 && !a.sawExample && !a.sawTarget && a.targetUse === 'used' && a.evidence === 'user';
