// 看剧 / 听写时「截这一帧学词」的流程（docs/picture.md「看剧时截一帧」）：截图 → 落盘 → 建图片素材 → 后台识图。
// 依赖全由调用方注入（components/FrameSnap.tsx 接真实的），本文件零 Tauri / IDB 依赖，test-frame-snap.mjs 直接测。
import type { PictureSource } from '../../types';
import type { DictLang } from '../dictionary';

export type FrameSnapOutcome =
  | { status: 'busy' }             // 上一张还在存，或 1 秒内连按
  | { status: 'noLang' }           // 认不出这部剧的语言
  | { status: 'noFrame' }          // 画面还没出来，或截不到（跨域）
  | { status: 'failed'; error: string }
  | { status: 'saved'; id: string; thumb: string; detecting: boolean };

export interface FrameSnapDeps {
  /** JPEG data URL of the current frame, or null when there's no picture to take. May throw (tainted canvas). */
  capture: () => string | null;
  /** The material's language, resolved only when a snap actually happens. */
  lang: () => DictLang | null;
  /** Seconds into the video, for the name and back-to-video jump. */
  at: () => number;
  /** Optional source video id for "back to video". */
  videoId?: () => string | null;
  /** Optional current subtitle line at the snap moment. */
  line?: () => string | null;
  importBytes: (dataUrl: string) => Promise<{ name: string }>;
  create: (input: {
    lang: DictLang;
    displayName: string;
    image: string;
    level: 'daily';
    lastPracticed: number;
    source?: PictureSource;
  }) => Promise<{ id: string }>;
  /** The source video's shelf name and lastPracticed: the snap is named like it and sorts right after it
   *  (never takes the home "continue" card). */
  source: () => Promise<{ lastPracticed?: number; name?: string } | null>;
  visionReady: () => boolean;
  /** Fire-and-forget background detection. */
  detect: (id: string) => void;
  now: () => number;
}

export const SNAP_GAP_MS = 1000;
const LINE_EPS = 0.001;

const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');

/** Format seconds into `MM:SS` or `H:MM:SS`. */
export function formatSnapTime(sec: number): string {
  const s = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = Math.floor(s % 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

/** 「剧名 · 12:34」（过一小时写成 1:02:03）。 */
export function snapTitle(name: string, sec: number): string {
  const base = name.trim() || 'Video';
  return `${base} · ${formatSnapTime(sec)}`;
}

/** Subtitle line at `sec` (inside line, or within `graceSec` seconds after line end). */
export function snapLineAt(
  lines: readonly { startTime: number; endTime: number; text: string }[],
  sec: number,
  graceSec = 3,
): string | null {
  if (!Number.isFinite(sec) || sec < 0 || !lines.length) return null;
  let best: { startTime: number; endTime: number; text: string } | null = null;
  for (const l of lines) {
    if (l.startTime <= sec + LINE_EPS && (!best || l.startTime >= best.startTime)) {
      best = l;
    }
  }
  if (!best || sec > best.endTime + graceSec) return null;
  const clean = best.text.replace(/\s+/g, ' ').trim();
  return clean || null;
}

/** One snapper per page: keeps the in-flight flag and the 1-second gap between presses. */
export function createFrameSnapper(deps: FrameSnapDeps) {
  let busy = false;
  let lastAt = -Infinity;
  return async function snap(name: string): Promise<FrameSnapOutcome> {
    const t0 = deps.now();
    if (busy || t0 - lastAt < SNAP_GAP_MS) return { status: 'busy' };
    lastAt = t0;
    const lang = deps.lang();
    if (!lang) return { status: 'noLang' };
    let dataUrl: string | null;
    try {
      dataUrl = deps.capture();
    } catch {
      return { status: 'noFrame' };
    }
    if (!dataUrl) return { status: 'noFrame' };
    // Capture timestamp, source id, and current line synchronously before async disk import.
    const rawAt = deps.at();
    const at = Number.isFinite(rawAt) && rawAt > 0 ? Math.round(rawAt * 100) / 100 : 0;
    const rawVideoId = deps.videoId?.()?.trim() || '';
    const rawLine = deps.line?.()?.replace(/\s+/g, ' ').trim() || '';
    const snapSource: PictureSource | undefined = rawVideoId
      ? { videoId: rawVideoId, sec: at, ...(rawLine ? { line: rawLine } : {}) }
      : undefined;
    busy = true;
    try {
      const imported = await deps.importBytes(dataUrl);
      const src = await deps.source().catch(() => null);
      const lastPracticed = Math.max(0, (src?.lastPracticed ?? deps.now()) - 1);
      const title = snapTitle(src?.name?.trim() || name, at);
      const rec = await deps.create({
        lang,
        displayName: title,
        image: imported.name,
        level: 'daily',
        lastPracticed,
        ...(snapSource ? { source: snapSource } : {}),
      });
      const detecting = deps.visionReady();
      if (detecting) deps.detect(rec.id);
      return { status: 'saved', id: rec.id, thumb: dataUrl, detecting };
    } catch (err) {
      return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    } finally {
      busy = false;
    }
  };
}
