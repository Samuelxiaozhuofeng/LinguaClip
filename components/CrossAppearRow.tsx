// 跨素材旧原声重遇安静折叠行（桌/移动共用，零 @tauri-apps 依赖）：默认折起，点开可回听此前素材里的原句原声。
import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Square, Volume2 } from 'lucide-react';
import { callAndroid, isAndroidNative } from '../mobile/platform/androidBridge';
import { findCrossAppearances, type CrossAppearance, type CrossAppearExcludeLine } from '../utils/crossAppear';
import * as Desktop from '../utils/desktop';
import type { DictLang } from '../utils/dictionary';
import { useT } from '../utils/i18n';
import { detectLang } from '../utils/langDetect';
import { getCrossAppear } from '../utils/storage';
import { isPictureId } from '../utils/picture/ids';

export interface CrossAppearRowProps {
  word: string;
  lang?: DictLang | null;
  excludeVideoId?: string;
  excludeLine?: CrossAppearExcludeLine;
  fallbackText?: string;
  compact?: boolean;
  onPlayItem?: (item: CrossAppearance) => void;
}

type DesktopMediaApi = typeof Desktop & {
  prepareSrc?: (path: string) => Promise<void>;
  clipPath?: (file: string) => Promise<string>;
};

export const canPlayCrossAppear = (
  item: CrossAppearance,
  _android: boolean,
  hasPrepareSrc: boolean,
): boolean => {
  if (isPictureId(item.videoId)) return false;
  if (item.clip?.file) return true;
  if (!item.videoPath || item.start < 0 || item.end <= item.start) return false;
  return !item.videoPath.startsWith('blob:') || hasPrepareSrc;
};

export async function resolveCrossAppearMedia(
  item: CrossAppearance,
  desktop: DesktopMediaApi = Desktop as DesktopMediaApi,
): Promise<{ src: string; from: number } | null> {
  if (isPictureId(item.videoId)) return null;
  if (item.clip?.file && desktop.resolveCardClipSrc) {
    const clipSrc = await desktop.resolveCardClipSrc(item.clip.file).catch(() => null);
    if (clipSrc) return { src: clipSrc, from: Math.max(0, item.start - item.clip.from) };
  }
  if (!item.videoPath || !desktop.videoSrcFromPath) return null;
  try {
    if (desktop.prepareSrc) await desktop.prepareSrc(item.videoPath);
    else if (item.videoPath.startsWith('blob:')) return null;
    const src = desktop.videoSrcFromPath(item.videoPath);
    return src ? { src, from: Math.max(0, item.start) } : null;
  } catch {
    return null;
  }
}

const CrossAppearRow: React.FC<CrossAppearRowProps> = ({
  word,
  lang,
  excludeVideoId,
  excludeLine,
  fallbackText,
  compact = false,
  onPlayItem,
}) => {
  const t = useT();
  const enabled = getCrossAppear();
  const android = isAndroidNative();
  const desktopApi = Desktop as DesktopMediaApi;
  const hasPrepareSrc = typeof desktopApi.prepareSrc === 'function';
  const [items, setItems] = useState<CrossAppearance[]>([]);
  const [open, setOpen] = useState(false);
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playingAuxRef = useRef(false);
  const seqRef = useRef(0);

  const stopAudio = () => {
    seqRef.current++;
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (audioRef.current) audioRef.current.pause();
    if (android && playingAuxRef.current) {
      playingAuxRef.current = false;
      void callAndroid('playback.stopAux').catch(() => {});
    }
    setPlayingIdx(null);
  };

  useEffect(() => () => { stopAudio(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const exText = excludeLine?.text;
  const exStart = excludeLine?.start;
  useEffect(() => {
    stopAudio();
    setOpen(false);
    const cleanWord = word.trim();
    if (!enabled || !cleanWord) { setItems([]); return; }
    const resolved = lang ?? detectLang([fallbackText || '', cleanWord]);
    let alive = true;
    findCrossAppearances(resolved, cleanWord, excludeVideoId, 5, exText ? { text: exText, start: exStart } : undefined)
      .then(list => { if (alive) setItems(list); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [enabled, word, lang, excludeVideoId, exText, exStart, fallbackText]); // eslint-disable-line react-hooks/exhaustive-deps

  const playItem = async (item: CrossAppearance, idx: number) => {
    if (onPlayItem) { onPlayItem(item); return; }
    if (playingIdx === idx) { stopAudio(); return; }
    stopAudio();
    const mySeq = seqRef.current;
    const dur = Math.max(0.6, item.end - item.start);

    // On Android native, route cut clips through Media3 aux playback; uncut lines reuse the
    // existing prepareSrc + videoSrcFromPath <audio> stretch pathway (same as mobile useReviewClip).
    if (android && item.clip?.file && desktopApi.clipPath) {
      const fullPath = await desktopApi.clipPath(item.clip.file).catch(() => null);
      if (fullPath && mySeq === seqRef.current) {
        setPlayingIdx(idx);
        playingAuxRef.current = true;
        try {
          await callAndroid('playback.playAux', { source: fullPath, pauseMain: true });
          if (mySeq !== seqRef.current) {
            if (!playingAuxRef.current) void callAndroid('playback.stopAux').catch(() => {});
            return;
          }
          timerRef.current = setTimeout(() => { if (mySeq === seqRef.current) stopAudio(); }, Math.round((dur + 0.5) * 1000));
          return;
        } catch {
          if (mySeq === seqRef.current) {
            playingAuxRef.current = false;
            setPlayingIdx(null);
          }
        }
      }
      if (mySeq !== seqRef.current) return;
    }

    const resolved = await resolveCrossAppearMedia(item, desktopApi);
    if (!resolved || mySeq !== seqRef.current) return;
    if (android) void callAndroid('playback.pause').catch(() => {});
    const audio = (audioRef.current ??= new Audio());
    audio.src = resolved.src;
    setPlayingIdx(idx);
    const onMeta = () => {
      if (mySeq !== seqRef.current) return;
      try { audio.currentTime = resolved.from; } catch { /* seek best-effort */ }
      audio.play().then(() => {
        if (mySeq !== seqRef.current) return;
        timerRef.current = setTimeout(() => { if (mySeq === seqRef.current) stopAudio(); }, Math.round((dur + 0.35) * 1000));
      }, () => { if (mySeq === seqRef.current) stopAudio(); });
    };
    audio.onloadedmetadata = onMeta;
    audio.onended = () => { if (mySeq === seqRef.current) stopAudio(); };
    audio.onerror = () => { if (mySeq === seqRef.current) stopAudio(); };
    if (audio.readyState >= 1) onMeta();
  };

  if (!enabled || items.length === 0) return null;

  const first = items[0].videoName || t('vocab.untitledSource');
  const label = items.length === 1
    ? t('vocab.seenInOne', { name: first })
    : t('vocab.seenIn', { name: first, n: items.length });

  return (
    <div className={`${compact ? 'mt-3 pt-2.5' : 'mt-2 pt-3'} border-t border-line/70`} data-testid="cross-appear-row">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 text-left text-xs text-mute hover:text-ink transition-colors py-0.5"
      >
        {open ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
        <span className="truncate">{label}</span>
      </button>
      {open && (
        <ul className="mt-2 space-y-2">
          {items.map((item, idx) => {
            const playable = !!onPlayItem || canPlayCrossAppear(item, android, hasPrepareSrc);
            const active = playingIdx === idx;
            return (
              <li key={`${item.videoId}-${item.start}-${idx}`} className="rounded-lg bg-shade/70 px-2.5 py-2 flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-[11px] text-mute truncate">{item.videoName || t('vocab.untitledSource')}</p>
                  <p className="font-serif text-[13px] leading-relaxed text-ink break-words mt-0.5">{item.text}</p>
                </div>
                {playable && (
                  <button
                    type="button"
                    onClick={() => { void playItem(item, idx); }}
                    aria-label={active ? t('vocab.stopClip') : t('vocab.playClip')}
                    title={active ? t('vocab.stopClip') : t('vocab.playClip')}
                    className={`shrink-0 w-8 h-8 rounded-lg flex items-center justify-center transition-colors ${
                      active ? 'bg-accent-soft text-accent' : 'text-mute hover:text-ink hover:bg-line/70'
                    }`}
                  >
                    {active ? <Square size={12} fill="currentColor" /> : <Volume2 size={14} />}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

export default CrossAppearRow;
