// 开口练本机识别小模型后台安装单例：跨卡片切换与浮层关闭持续下载，不因卡片卸载中止；
// 卡片只订阅进度，浮层订阅 completedSeq 在装完后刷新识别状态。
import { speakAsr } from './speakAsr';

export interface SpeakAsrInstallState {
  running: boolean;
  pct: number;
  error: boolean;
  completedSeq: number;
}

export type SpeakAsrInstallListener = (state: SpeakAsrInstallState) => void;

export interface SpeakAsrInstaller {
  start: () => Promise<void>;
  subscribe: (listener: SpeakAsrInstallListener) => () => void;
  getState: () => SpeakAsrInstallState;
}

export function createSpeakAsrInstaller(
  installFn: (onProgress: (pct: number) => void) => Promise<void>,
): SpeakAsrInstaller {
  let state: SpeakAsrInstallState = {
    running: false,
    pct: 0,
    error: false,
    completedSeq: 0,
  };
  let inflight: Promise<void> | null = null;
  const listeners = new Set<SpeakAsrInstallListener>();

  const emit = () => {
    for (const fn of [...listeners]) {
      try {
        fn(state);
      } catch (err) {
        console.error(err);
      }
    }
  };

  const getState = (): SpeakAsrInstallState => state;

  const subscribe = (listener: SpeakAsrInstallListener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const start = (): Promise<void> => {
    if (inflight) return inflight;
    state = { ...state, running: true, pct: 0, error: false };
    emit();

    const task = (async () => {
      try {
        await installFn(rawPct => {
          const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
          if (!state.running) return;
          state = { ...state, pct };
          emit();
        });
        state = {
          running: false,
          pct: 100,
          error: false,
          completedSeq: state.completedSeq + 1,
        };
        emit();
      } catch (err) {
        console.error(err);
        state = {
          ...state,
          running: false,
          pct: 0,
          error: true,
        };
        emit();
      } finally {
        if (inflight === task) inflight = null;
      }
    })();

    inflight = task;
    return task;
  };

  return { start, subscribe, getState };
}

const singleton = createSpeakAsrInstaller(onProgress => speakAsr.installBaseModel(onProgress));

export const start = singleton.start;
export const subscribe = singleton.subscribe;
export const getState = singleton.getState;
export const speakAsrInstall: SpeakAsrInstaller = singleton;
