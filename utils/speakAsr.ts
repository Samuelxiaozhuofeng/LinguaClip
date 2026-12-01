// 开口练语音识别（「你说的」，docs/speak-drill.md）：遵循导入与转录当前模式（本机绝不偷传云端），
// 本机优先已装 turbo / small → 开口练小模型 base（免 VAD），并发单活且取消透传至 Rust。
import { isBadKey } from './aiConfig';
import {
  installSpeakBaseModel,
  shadowTranscribe,
  speakBaseModelStatus,
  type ShadowTranscribeArgs,
  type SpeakBaseModelStatus,
} from './desktopMedia';
import { IS_WINDOWS } from './platform';
import type { DrillAsrState, SpeakAsrApi } from './speakDrill/contract';
import { getTranscribeConfig, type TranscribeConfig } from './transcribeConfig';

// 本机专用偏好键（不进跨端同步白名单）：记录用户在「本机模式」下是否显式点过「改用已配的云端识别」。
export const SPEAK_DRILL_ASR_KEY = 'linguaclip_speak_drill_asr';

type CloudTarget =
  | { engine: 'groq'; apiKey: string }
  | { engine: 'bailian'; apiKey: string }
  | { engine: 'custom'; apiKey: string; apiUrl: string; model: string };

export type ResolvedDrillAsrPlan = {
  state: DrillAsrState;
  request: Omit<ShadowTranscribeArgs, 'wavBytes' | 'lang' | 'signal' | 'jobId'> | null;
};

const makeAbortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

// Matches src-tauri/src/shadow.rs `validate_lang` (8 languages + auto).
const SUPPORTED_ASR_LANGS = new Set(['en', 'es', 'ja', 'zh', 'fr', 'de', 'ko', 'no', 'auto']);

/** Map any language code unsupported by Rust `shadow.rs:validate_lang` (e.g. `'other'`) to `'auto'`. */
export function normalizeDrillAsrLang(lang: string): string {
  const base = (lang || '').trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_ASR_LANGS.has(base) ? base : 'auto';
}

const okKey = (raw: string): boolean => {
  const s = raw.trim();
  return !!s && !isBadKey(s);
};

// Strict mode dispatch for cloud modes: matches hooks/useShadowing.ts resolveDesktopAsr.
function activeCloudTarget(cfg: TranscribeConfig): CloudTarget | null {
  if (cfg.mode === 'cloud') {
    return okKey(cfg.groqKey) ? { engine: 'groq', apiKey: cfg.groqKey.trim() } : null;
  }
  if (cfg.mode === 'bailian') {
    return okKey(cfg.bailianKey) ? { engine: 'bailian', apiKey: cfg.bailianKey.trim() } : null;
  }
  if (cfg.mode === 'custom') {
    const apiUrl = cfg.customUrl.trim();
    if (!apiUrl || !okKey(cfg.customKey)) return null;
    return {
      engine: 'custom',
      apiKey: cfg.customKey.trim(),
      apiUrl,
      model: cfg.customModel.trim() || 'whisper-1',
    };
  }
  return null;
}

// Used ONLY when cfg.mode === 'local' to check whether an explicit cloud opt-in is available.
function anyCloudTarget(cfg: TranscribeConfig): CloudTarget | null {
  if (okKey(cfg.groqKey)) return { engine: 'groq', apiKey: cfg.groqKey.trim() };
  if (okKey(cfg.bailianKey)) return { engine: 'bailian', apiKey: cfg.bailianKey.trim() };
  const apiUrl = cfg.customUrl.trim();
  if (apiUrl && okKey(cfg.customKey)) {
    return {
      engine: 'custom',
      apiKey: cfg.customKey.trim(),
      apiUrl,
      model: cfg.customModel.trim() || 'whisper-1',
    };
  }
  return null;
}

const localModelArg = (m: 'turbo' | 'small' | 'base'): string =>
  m === 'turbo' ? 'standard' : m === 'small' ? 'light' : 'base';

export function getDrillUseCloud(): boolean {
  try {
    const raw = localStorage.getItem(SPEAK_DRILL_ASR_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return parsed?.useCloud === true;
  } catch {
    return false;
  }
}

export function setDrillUseCloud(on: boolean): void {
  try {
    localStorage.setItem(SPEAK_DRILL_ASR_KEY, JSON.stringify({ useCloud: !!on }));
  } catch {
    // localStorage unavailable
  }
}

/**
 * Pure state & request resolver for speak-drill ASR.
 * Invariant: when `cfg.mode === 'local'` and `useCloud === false`, NEVER returns a cloud request
 * even if cloud keys are configured.
 */
export function resolveDrillAsrPlan(
  cfg: TranscribeConfig,
  useCloud: boolean,
  localStatus: SpeakBaseModelStatus | null,
  isWindows = IS_WINDOWS,
): ResolvedDrillAsrPlan {
  if (cfg.mode !== 'local') {
    const target = activeCloudTarget(cfg);
    if (target) {
      return {
        state: { engine: 'cloud', mode: 'cloud', canInstallBase: false, cloudConfigured: true },
        request: target,
      };
    }
    return {
      state: { engine: 'none', mode: 'cloud', canInstallBase: false, cloudConfigured: false },
      request: null,
    };
  }

  const optInCloud = anyCloudTarget(cfg);
  const cloudConfigured = !!optInCloud;

  // Local model takes priority whenever ready: installing a local model automatically returns to local.
  if (localStatus?.ready && localStatus.activeModel) {
    const localModel = localStatus.activeModel;
    return {
      state: {
        engine: 'local',
        mode: 'local',
        localModel,
        canInstallBase: false,
        cloudConfigured,
      },
      request: {
        engine: 'local',
        model: localModelArg(localModel),
        gpu: isWindows && cfg.gpu,
        gpuName: cfg.gpuName || null,
      },
    };
  }

  if (useCloud && optInCloud) {
    return {
      state: { engine: 'cloud', mode: 'local', canInstallBase: false, cloudConfigured: true },
      request: optInCloud,
    };
  }

  return {
    state: {
      engine: 'none',
      mode: 'local',
      canInstallBase: true,
      cloudConfigured,
    },
    request: null,
  };
}

// Single-flight controller: a new drillTranscribe call cancels any previous in-flight recognition.
let activeDrillController: AbortController | null = null;

async function readLocalStatus(cfg: TranscribeConfig): Promise<SpeakBaseModelStatus | null> {
  try {
    return await speakBaseModelStatus(cfg.localModel, IS_WINDOWS && cfg.gpu);
  } catch {
    return null;
  }
}

export async function getDrillAsrState(): Promise<DrillAsrState> {
  const cfg = getTranscribeConfig();
  const useCloud = getDrillUseCloud();
  const localStatus = cfg.mode === 'local' ? await readLocalStatus(cfg) : null;
  return resolveDrillAsrPlan(cfg, useCloud, localStatus).state;
}

export async function drillTranscribe(
  wav: Uint8Array,
  lang: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw makeAbortError();

  // Cancel any earlier in-flight speak-drill transcription immediately (propagates to Rust via shadow_cancel).
  const prev = activeDrillController;
  if (prev) prev.abort();

  const ac = new AbortController();
  activeDrillController = ac;
  const onCallerAbort = () => ac.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    const cfg = getTranscribeConfig();
    const useCloud = getDrillUseCloud();
    const localStatus = cfg.mode === 'local' ? await readLocalStatus(cfg) : null;
    if (ac.signal.aborted) throw makeAbortError();

    const plan = resolveDrillAsrPlan(cfg, useCloud, localStatus);
    if (!plan.request) {
      throw new Error(plan.state.mode === 'cloud' ? 'cloud:key' : 'shadow:whisper_missing');
    }

    const res = await shadowTranscribe({
      ...plan.request,
      wavBytes: wav,
      lang: normalizeDrillAsrLang(lang),
      signal: ac.signal,
    });
    if (ac.signal.aborted) throw makeAbortError();
    const text = (res.text || res.words.map(w => w.word).join(' ')).trim();
    return text;
  } finally {
    signal?.removeEventListener('abort', onCallerAbort);
    if (activeDrillController === ac) activeDrillController = null;
  }
}

export async function installBaseModel(
  onProgress: (pct: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const cfg = getTranscribeConfig();
  await installSpeakBaseModel(onProgress, { gpu: IS_WINDOWS && cfg.gpu, signal });
}

export const speakAsr: SpeakAsrApi = {
  getDrillAsrState,
  drillTranscribe,
  installBaseModel,
  setDrillUseCloud,
};
