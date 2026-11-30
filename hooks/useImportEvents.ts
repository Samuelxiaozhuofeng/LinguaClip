// 全局导入任务监听：挂在 App 根部，练习页不卸载，避免漏掉导入进度与 YouTube 选片事件。
import { useEffect } from 'react';
import { markInterruptedJobs, startImportListener } from '../utils/importJob';

export function useImportEvents(): void {
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    markInterruptedJobs().catch(console.error)
      .then(() => startImportListener())
      .then(fn => { if (cancelled) fn(); else unlisten = fn; })
      .catch(console.error);
    return () => { cancelled = true; unlisten?.(); };
  }, []);
}
