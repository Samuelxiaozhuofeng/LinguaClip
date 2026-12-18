// 保留原声构建流水线（utils/keepAudioBuild.ts）的真实依赖：视频库、标记、复习卡、清单、本机任务日志与 keep_audio_* 原生命令。测试注入替身，不走这里。
import { getVideoFromDB } from './fileSystemAccess';
import { getAllCards } from './review';
import { loadWatchMarks } from './watchMarks';
import { loadKeepAudio, writeKeepAudio } from './keepAudioStore';
import { readKeepJobs, setKeepJob } from './keepAudioJobs';
import { keepAudioCancel, keepAudioCleanParts, keepAudioCommit, keepAudioCut, keepAudioProbe, keepAudioList, keepAudioVerify, keepVisualMake } from './desktop';
import { getKeepVisualMode } from './keepVisual';
import type { KeepBuildDeps } from './keepAudioBuild';

export const keepBuildDeps = (): KeepBuildDeps => ({
  getRecord: id => getVideoFromDB(id),
  loadMarks: loadWatchMarks,
  cardsFor: async id => (await getAllCards()).filter(c => c.videoId === id),
  loadKeep: loadKeepAudio,
  writeKeep: writeKeepAudio,
  readJob: id => readKeepJobs()[id],
  setJob: setKeepJob,
  probe: keepAudioProbe,
  cut: keepAudioCut,
  cancel: keepAudioCancel,
  verify: keepAudioVerify,
  commit: keepAudioCommit,
  cleanParts: keepAudioCleanParts,
  now: () => Date.now(),
  visualMode: getKeepVisualMode,
  visualMake: keepVisualMake,
  keptHere: async () => new Map((await keepAudioList()).map(f => [f.name, f.bytes])),
});
