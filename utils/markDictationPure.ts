// 回听听写的结果怎么记（docs/relisten.md「回听里的求助入口」）：全对且没借助过 = blind；有错 / 偷看 = helped；不进 FSRS、不打分、不建卡。
export type MarkDictationVerdict =
  | 'blind'   // 全对、这条没借助过、这次没偷看：记 understood 'blind'，回车 = 前进
  | 'right'   // 全对但借助过（或这次偷看了）：不记懂了，回车 = 照常「懂了」并前进
  | 'wrong';  // 有错：记 helped，回车 = 再写一次

export function markDictationVerdict(o: { correct: boolean; peeked: boolean; markHelped: boolean }): MarkDictationVerdict {
  if (!o.correct) return 'wrong';
  return o.peeked || o.markHelped ? 'right' : 'blind';
}

// What the result says it will write: helped for a wrong line or a peek.
export const verdictNotesHelped = (v: MarkDictationVerdict, peeked: boolean) => v === 'wrong' || peeked;

// Enter on the result: blind is already written (or the line was understood before) → just move on;
// right → the normal "understood" (its kind worked out by the replay); wrong → try again.
export function dictationEnterAction(v: MarkDictationVerdict, alreadyUnderstood: boolean): 'next' | 'understood' | 'retry' {
  if (v === 'wrong') return 'retry';
  return v === 'blind' || alreadyUnderstood ? 'next' : 'understood';
}
