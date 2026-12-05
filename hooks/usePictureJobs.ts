// 看图学词生图任务根部挂载 Hook：挂在 App 根部，启动时续查未完成的异步生图并将中断的提交标为受理未知。
import { useEffect } from 'react';
import { recoverPictureGenJobs } from '../utils/picture/genJobs';

export function usePictureJobs(): void {
  useEffect(() => {
    void recoverPictureGenJobs();
  }, []);
}
