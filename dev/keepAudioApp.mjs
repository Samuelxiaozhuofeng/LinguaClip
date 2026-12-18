// 保留原声端到端测试的「App 进程」：把真模块（预检 / 构建 / 释放 / 批量 / 中断恢复 / 能力判断 / 复习卡取声 / 备份恢复 / 重新关联 …）
// 打成一份，接上 dev/keepAudioWorld.mjs 的真文件系统替身 + 内存 IndexedDB（dev/txIdb.mjs）+ 内存 localStorage。
// restart() = 重新 import 一份新实例（内存里的授权令牌、队列、缓存全没了，库与文件都还在）= 杀进程后重启；
// killAt(videoId, phase) = 任务日志写到这个 phase 那一刻「进程死了」：之后原生调用全部挂住、本机存储拒写。
import { build } from 'esbuild';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTxIdb } from './txIdb.mjs';
import { createWorld, decodeF32, desktopBridgePlugin } from './keepAudioWorld.mjs';

const ENTRY = [
  "export * from './utils/keepAudioReleaseRun.ts';",
  "export { prepareRelease, confirmRelease, preflightRelease, recheckExternal, switchToManual, clearReleaseTokens, releaseTokenCount } from './utils/keepAudioRelease.ts';",
  "export { createBatch } from './utils/keepAudioBatch.ts';",
  "export { recoverKeepJobsAtStart } from './utils/keepAudioRecoveryRun.ts';",
  "export { mediaCaps, keptSource, clearKeepCapsCache } from './utils/keepAudioCaps.ts';",
  "export { findSource, fillClips } from './utils/clips.ts';",
  "export { loadKeepAudio, mutateKeepAudio, readAllKeepAudio } from './utils/keepAudioStore.ts';",
  "export { recordAppMade } from './utils/keepAudioMade.ts';",
  "export { recordAppMadeNow, noteAppMade } from './utils/keepAudioMadeRun.ts';",
  "export { readKeepJobs, KEEP_JOBS_KEY } from './utils/keepAudioJobs.ts';",
  "export { keepCutArgs } from './utils/keepAudioArgs.ts';",
  "export { planOrphanClean, cleanOrphanFiles } from './utils/keepAudioManage.ts';",
  "export { syncKeepAudioBatch } from './utils/keepAudioIds.ts';",
  "export { saveVideoToDB, getAllVideosFromDB, getVideoFromDB } from './utils/fileSystemAccess.ts';",
  "export { patchVideoRecord } from './utils/videoStorage.ts';",
  "export { addLine, addWord, getAllCards, deleteVideoCards, removeCard } from './utils/review.ts';",
  "export { addFocusLine } from './utils/reviewFocus.ts';",
  "export { addWatchMark, updateWatchMarkStatus, loadWatchMarks, removeWatchMark } from './utils/watchMarks.ts';",
  "export { setWatchPos, getWatchPos } from './utils/storage.ts';",
  "export { setWatchDone, setShelfFlag, getHomeShelf } from './utils/homeShelfPrefs.ts';",
  "export { saveBackup } from './utils/backupData.ts';",
  "export { openBackup, startRestore, bootRestore } from './utils/restore.ts';",
  "export { applyRelink } from './hooks/keptLaunch.ts';",
  "export { srtHash } from './utils/syncClock.ts';",
  "export { parseSRT } from './utils/srtParser.ts';",
].join('\n');

export async function bootApp(tag) {
  const root = mkdtempSync(join(tmpdir(), `keep-e2e-${tag}-`));
  const ls = new Map(), ss = new Map();
  let world = null;
  const kill = { id: null, phase: null };
  const storage = (m, guard) => ({
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      if (guard && world?.faults.dead) throw new Error('killed: storage gone');
      m.set(k, String(v));
      // 任务日志写到目标 phase：这一刻「进程死了」。
      if (guard && kill.id && k === 'linguaclip_keep_jobs') {
        try { if (JSON.parse(v)[kill.id]?.phase === kill.phase) { world.faults.dead = true; kill.id = null; } } catch { /* not ours */ }
      }
    },
    removeItem: k => { if (guard && world?.faults.dead) throw new Error('killed'); m.delete(k); },
    key: i => [...m.keys()][i] ?? null, get length() { return m.size; }, clear: () => m.clear(),
  });
  globalThis.localStorage = new Proxy(storage(ls, true), { ownKeys: () => [...ls.keys()], getOwnPropertyDescriptor: (t, k) => (ls.has(k) ? { enumerable: true, configurable: true, value: ls.get(k) } : Reflect.getOwnPropertyDescriptor(t, k)) });
  globalThis.sessionStorage = storage(ss, false);
  globalThis.location = { reload() {} };
  // 「杀进程」靠换一份模块实例模拟：Node ≥24 自带的 navigator.locks 是整个 node 进程共用的，死掉那份持有的锁永远不放，
  // 和真 App（进程死了锁随之释放）不符。去掉它，让每份实例用 localLocks 里自己的进程内锁。
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node', language: 'en' }, configurable: true, writable: true });
  globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
  const fake = createTxIdb();
  globalThis.indexedDB = fake.indexedDB;
  // 浏览器端解码（keepAudioPlayCheck.decodeUrl）的 node 版：地址就是绝对路径，真用 ffmpeg 解码；进程「死了」就挂住。
  globalThis.fetch = async url => (world?.faults.dead ? new Promise(() => {}) : { ok: existsSync(url), status: existsSync(url) ? 200 : 404, arrayBuffer: async () => ({ __path: url }) });
  globalThis.OfflineAudioContext = class {
    async decodeAudioData(buf) {
      const d = decodeF32(buf.__path);
      return { duration: d.duration, sampleRate: d.sampleRate, length: d.length, getChannelData: () => d.data };
    }
  };

  const out = join(root, 'app.mjs');
  await build({ stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: out, plugins: [desktopBridgePlugin], logLevel: 'error' });
  let boots = 0;
  const load = () => import(`${pathToFileURL(out).href}?boot=${++boots}`);
  world = createWorld(root, { keepCutArgs: (await load()).keepCutArgs });
  globalThis.__BRIDGE__ = world.nextGen();
  let K = await load();

  const app = {
    root, ls, ss, fake, world,
    get K() { return K; },
    /** 杀进程后重启：新模块实例（令牌、队列、缓存清空），库和文件照旧；「死」状态解除。 */
    async restart() {
      globalThis.__BRIDGE__ = world.nextGen(); // 旧实例那一代永远挂住
      world.faults.dead = false; kill.id = null;
      K = await load();
      return K;
    },
    killAt(videoId, phase) { kill.id = videoId; kill.phase = phase; },
    /** 换一台空电脑：学习库、本机存储、kept-audio/ 全清（备份目录留着）。 */
    async wipe() {
      for (const db of fake.data.values()) for (const st of db.values()) st.clear();
      ls.clear(); ss.clear();
      rmSync(world.kept, { recursive: true, force: true });
      (await import('node:fs')).mkdirSync(world.kept, { recursive: true });
      return app.restart();
    },
    jobs: () => JSON.parse(ls.get('linguaclip_keep_jobs') ?? '{}'),
    done: () => rmSync(root, { recursive: true, force: true }),
  };
  return app;
}

/** 秒 → SRT 时间。 */
export const srtTime = sec => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
export const srtOf = lines => lines.map(([s, e, t], i) => `${i + 1}\n${srtTime(s)} --> ${srtTime(e)}\n${t}\n`).join('\n');
