// 开口练首屏「我的表达」区块的开关门（docs/sentence-mining.md「我的表达（C）」）：开口练 + 轮到你说 + 我的表达都开才出现，
// 关掉 = 整块消失（连代码都不加载）；库里没视频、没原句时也照样显示。
import React, { lazy, Suspense, useSyncExternalStore } from 'react';
import { myExprOn, subscribePracticeConfig } from '../utils/storage';

const MyExprPanel = lazy(() => import('./MyExprPanel'));

export const MyExprSlot: React.FC = () => {
  const on = useSyncExternalStore(subscribePracticeConfig, myExprOn);
  return on ? <Suspense fallback={null}><MyExprPanel /></Suspense> : null;
};
