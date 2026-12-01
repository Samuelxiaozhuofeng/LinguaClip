// 集末小结页（听写 / 看剧 / 精听 / 阅读）里的「开口练这集 N 句」入口按钮：
// 只在设置开启且该集有可练句时出现，点击打开开口练独立浮层。
import React, { Suspense, lazy, useEffect, useState } from 'react';
import { getSpeakDrill } from '../utils/storage';
import { speakDrill } from '../utils/speakDrill';
import type { DrillRoundPlan } from '../utils/speakDrill/contract';
import { useT } from '../utils/i18n';
import { MicIcon } from './MicIcon';
import { Btn } from './ui';

// 懒加载：WatchSummary 被 pro/ReaderPage 引用，静态引入开口练会经 SpeakDrillHome → @pro 绕回 pro/index 造成初始化顺序报错。
const SpeakDrill = lazy(() => import('./SpeakDrill'));

const SpeakDrillEpisodeBtn: React.FC<{
  videoId?: string | null;
  title: string;
}> = ({ videoId, title }) => {
  const t = useT();
  const enabled = getSpeakDrill();
  const [plan, setPlan] = useState<DrillRoundPlan | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!enabled || !videoId) {
      setPlan(null);
      return;
    }
    let live = true;
    speakDrill
      .buildEpisodeRound(videoId, 5)
      .then(p => { if (live) setPlan(p); })
      .catch(err => {
        console.error(err);
        if (live) setPlan(null);
      });
    return () => { live = false; };
  }, [enabled, videoId]);

  if (!enabled || !videoId || !plan || plan.items.length === 0) return null;

  return (
    <>
      <Btn onClick={() => setOpen(true)}>
        <MicIcon size={15} /> {t('speakDrill.episodeBtn', { n: plan.items.length })}
      </Btn>
      {open && (
        <Suspense fallback={null}>
          <SpeakDrill
            episode={{ videoId, title, plan }}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
};

export default SpeakDrillEpisodeBtn;
