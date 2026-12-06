// 看图学词生图任务根部挂载 Hook：挂在 App 根部，启动时续查未完成的异步生图并将中断的提交标为受理未知；并登记「提前准备发音」用的真实取音函数与排队识图订阅。
import { useEffect, useSyncExternalStore } from 'react';
import { recoverPictureGenJobs } from '../utils/picture/genJobs';
import { getDetectQueueSnapshot, subscribePictureJobs } from '../utils/picture/jobs';
import type { DetectQueueSnapshot } from '../utils/picture/detectQueue';
import { setPrewarmDeps } from '../utils/picture/prewarmVoice';
import { synthesizeTts } from '../utils/tts/route';
import { prewarmWordVoice } from '../utils/wordVoice';

export function usePictureJobs(): void {
  useEffect(() => {
    setPrewarmDeps({ word: prewarmWordVoice, sentence: (text, lang) => synthesizeTts(text, lang).then(r => !!r.audio) });
    void recoverPictureGenJobs();
  }, []);
}

export function usePictureDetectQueue(): DetectQueueSnapshot {
  return useSyncExternalStore(subscribePictureJobs, getDetectQueueSnapshot);
}
