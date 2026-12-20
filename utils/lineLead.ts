// 听写页整句起播的提前量（docs/import.md「字幕行时间」）：转录出来的句首常比真正开口晚一点，
// 精确从行起点放会截掉首词的辅音；整句起播都从起点前 LINE_LEAD_SEC 开始。只管播放位置，字幕和卡片时间不动。

export const LINE_LEAD_SEC = 0.2;

// 整句从哪里开始放。
export const lineFrom = (start: number) => Math.max(0, start - LINE_LEAD_SEC);

// 听写页切到这一句时播放头挪到哪；null = 原地接着放。
// fresh = 主动换到了另一句（下一句 / 上一句 / 继续 / 点时间线 / 收藏句 / 换段）：不管播放头在哪（还在上一句里、
// 停在上一句句末、首尾相接、重叠、在提前量里），都从这一句的提前量起点放。
// 不是 fresh（同一句换模式、拖进度条拖进来）：落在句子范围附近就原地放，离起点还早 0.5 秒以上或已过句尾才回到起点。
export function lineChangeSeek(t: number, start: number, end: number, fresh: boolean): number | null {
  const from = lineFrom(start);
  if (fresh) return Math.abs(t - from) < 0.01 ? null : from;
  return t < start - 0.5 || t > end ? from : null;
}
