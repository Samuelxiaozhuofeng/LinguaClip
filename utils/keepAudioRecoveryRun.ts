// 中断恢复（utils/keepAudioRecovery.ts）的真实依赖与启动入口：index.tsx 在 App 挂上之后调一次（恢复备份没完成时不会走到这里）。
import { getVideoFromDB } from './fileSystemAccess';
import { keepAudioCleanParts, keepAudioPresence } from './desktop';
import { loadKeepAudio, mutateKeepAudio } from './keepAudioStore';
import { readKeepJobs, setKeepJob } from './keepAudioJobs';
import { recoverKeepJobs } from './keepAudioRecovery';
import { revokeAppMade } from './keepAudioMade';

let ran: Promise<void> | null = null; // StrictMode / 第二次调用共用一次
export const recoverKeepJobsAtStart = () => ran ??= (async () => {
  const r = await recoverKeepJobs({
    readJobs: () => readKeepJobs(),
    setJob: setKeepJob,
    cleanOldParts: olderMs => keepAudioCleanParts(olderMs),
    videoPath: async id => (await getVideoFromDB(id))?.videoPath ?? null,
    // 要正面证据：原生三态里只有 absent（父目录在、文件明确不在）算不在；unknown（无权限、卷没挂上）抛出 → 这一集不动。
    exists: async path => {
      const p = await keepAudioPresence(path);
      if (p === 'unknown') throw new Error(`keep:presence unknown ${path}`);
      return p === 'present';
    },
    loadKeep: loadKeepAudio,
    markReleased: (id, how, at) => mutateKeepAudio(id, cur => (cur ? { ...cur, released: { at, how }, updatedAt: Math.max(at, cur.updatedAt + 1) } : null)),
    forgetMade: path => revokeAppMade(path),
    now: () => Date.now(),
  });
  if (r.status === 'unknown') console.error('[keepAudio] recovery skipped, job log unreadable:', r.why);
  else if (r.errors.length) console.error('[keepAudio] recovery:', r.errors);
})().catch(e => { console.error('[keepAudio] recovery failed:', e); });
