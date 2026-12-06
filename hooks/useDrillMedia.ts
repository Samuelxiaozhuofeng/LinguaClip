// 开口练单卡媒体与原声播放 hook：
// - 照 ReviewSession 的 findSource 取源（原文件优先，其次复习卡片段，AI 句读 audioPath）；
// - 视频句题面定格在这句开头一帧、静音，翻面连声音从句头放到句尾停；
// - 「听上一句」(Q) 在题面播上一句，播完回到当前句首帧定格；
// - 原文件和片段都找不到时退回系统朗读并标 sourceMissing。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DrillItem } from '../utils/speakDrill/contract';
import { findSource, type Source } from '../utils/clips';
import { isAudioPath, pathExists, pictureFile, videoSrcFromPath } from '../utils/desktop';
import { getAllCards, getCard, lineCardId, type ReviewCard } from '../utils/review';
import { getAudioPaddingConfig } from '../utils/storage';
import { loadClip, releaseClip, type Clip } from '../utils/speech';
import { isCustomTtsActive } from '../utils/tts/route';
import { clipRangeForDrill, speechLangTag } from '../utils/speakDrillAlign';
import { isPictureId } from '../utils/picture/ids';

export interface DrillMediaSource extends Source {
  fullFile?: boolean;
}

export type DrillPlayingKind = 'orig' | 'prev' | null;

async function resolveDrillSource(item: DrillItem): Promise<{ source: DrillMediaSource | null; missing: boolean }> {
  if (item.kind === 'picture') {
    return { source: null, missing: false };
  }
  if (item.kind === 'ai') {
    if (item.audioPath && await pathExists(item.audioPath).catch(() => false)) {
      return { source: { path: item.audioPath, offset: 0, fullFile: true }, missing: false };
    }
    return { source: null, missing: false };
  }

  if (!item.videoId || isPictureId(item.videoId) || item.start === undefined || item.end === undefined) {
    return { source: null, missing: true };
  }

  const cardId = lineCardId(item.videoId, item.start);
  const existing = await getCard(cardId).catch(() => null);
  const probe: ReviewCard = existing ?? ({
    id: cardId,
    deck: 'line',
    videoId: item.videoId,
    videoName: item.sourceTitle,
    text: item.text,
    start: item.start,
    end: item.end,
    reasons: [],
    saved: false,
    addedAt: 0,
    fsrs: {} as ReviewCard['fsrs'],
  });

  const src = await findSource(probe).catch(() => null);
  if (src) return { source: src, missing: false };

  // 原视频已删且本句不是句子卡时，看看同句单词卡是否保留了片段
  if (!existing?.clip) {
    const all = await getAllCards().catch(() => []);
    const clipped = all.find(c => c.videoId === item.videoId && Math.abs(c.start - item.start!) < 0.01 && !!c.clip);
    if (clipped) {
      const clipSrc = await findSource(clipped, null).catch(() => null);
      if (clipSrc) return { source: clipSrc, missing: false };
    }
  }

  return { source: null, missing: true };
}

function speakSystem(text: string, lang: string, onEnd: () => void) {
  if (typeof speechSynthesis === 'undefined') {
    onEnd();
    return;
  }
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = speechLangTag(lang);
    u.onend = onEnd;
    u.onerror = onEnd;
    speechSynthesis.speak(u);
  } catch {
    onEnd();
  }
}

export interface UseDrillMediaOptions {
  item: DrillItem;
  cardSig: string;
  revealed: boolean;
  onBeforePlay?: () => void;
}

export interface DrillMediaState {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  source: DrillMediaSource | null | undefined;
  sourceMissing: boolean;
  videoSrc: string | undefined;
  hasVideoVisual: boolean;
  pictureSrc: string | undefined;
  hasPictureVisual: boolean;
  hasStageVisual: boolean;
  onPictureError: () => void;
  playingKind: DrillPlayingKind;
  onLoadedMetadata: () => void;
  playOriginal: () => void;
  playPrev: () => void;
  freezeFront: () => void;
  stop: () => void;
}

export function useDrillMedia({ item, cardSig, revealed, onBeforePlay }: UseDrillMediaOptions): DrillMediaState {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [resolved, setResolved] = useState<{ sig: string; source: DrillMediaSource | null; missing: boolean } | null>(null);
  const [picResolved, setPicResolved] = useState<{ sig: string; src: string | null } | null>(null);
  const [picBrokenSig, setPicBrokenSig] = useState('');
  const [playingKind, setPlayingKind] = useState<DrillPlayingKind>(null);

  const itemRef = useRef(item);
  itemRef.current = item;
  const revealedRef = useRef(revealed);
  revealedRef.current = revealed;
  const onBeforePlayRef = useRef(onBeforePlay);
  onBeforePlayRef.current = onBeforePlay;

  const rafRef = useRef(0);
  const stopAtRef = useRef<{ end: number; then?: () => void } | null>(null);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const pendingFlipPlayRef = useRef(false);
  const ttsSeqRef = useRef(0);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsClipRef = useRef<Clip | null>(null);
  const mountedRef = useRef(true);

  const source = resolved?.sig === cardSig ? resolved.source : undefined;
  const sourceMissing = resolved?.sig === cardSig ? resolved.missing : false;
  const sourceRef = useRef<DrillMediaSource | null | undefined>(source);
  sourceRef.current = source;

  const stop = useCallback(() => {
    ttsSeqRef.current += 1;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    stopAtRef.current = null;
    pendingActionRef.current = null;
    pendingFlipPlayRef.current = false;
    const v = videoRef.current;
    if (v) v.pause();
    const ta = ttsAudioRef.current;
    if (ta) {
      ta.onended = null;
      ta.onerror = null;
      ta.pause();
    }
    if (ttsClipRef.current) {
      releaseClip(ttsClipRef.current);
      ttsClipRef.current = null;
    }
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    if (mountedRef.current) setPlayingKind(null);
  }, []);

  const freezeFront = useCallback(() => {
    const src = sourceRef.current;
    const cur = itemRef.current;
    const v = videoRef.current;
    if (!src || src.fullFile || src.image || isAudioPath(src.path) || !v) return;
    if (cur.kind !== 'video' && cur.kind !== 'starter') return;
    const target = Math.max(0, (cur.start ?? 0) - src.offset);
    const apply = () => {
      const el = videoRef.current;
      if (!el || revealedRef.current) return;
      el.muted = true;
      el.pause();
      try { el.currentTime = target; } catch { /* ignore */ }
    };
    const expectedUrl = videoSrcFromPath(src.path);
    if (v.readyState >= 1 && v.getAttribute('src') === expectedUrl) apply();
    else pendingActionRef.current = apply;
  }, []);

  const watchEnd = useCallback(() => {
    rafRef.current = requestAnimationFrame(() => {
      const v = videoRef.current;
      const s = stopAtRef.current;
      if (!v || !s) return;
      if (v.currentTime >= s.end || v.ended) {
        const done = s.then;
        stopAtRef.current = null;
        rafRef.current = 0;
        v.pause();
        if (mountedRef.current) setPlayingKind(null);
        done?.();
      } else {
        watchEnd();
      }
    });
  }, []);

  const playSpan = useCallback((
    src: DrillMediaSource,
    from: number,
    to: number,
    kind: Exclude<DrillPlayingKind, null>,
    fallbackText: string,
    then?: () => void,
  ) => {
    stop();
    onBeforePlayRef.current?.();
    const startSec = src.fullFile ? 0 : Math.max(0, from - src.offset);
    const endSec = src.fullFile
      ? Number.POSITIVE_INFINITY
      : kind === 'prev'
        ? Math.max(startSec, to - src.offset)
        : Math.max(startSec + 0.1, to - src.offset);

    const run = () => {
      const v = videoRef.current;
      if (!v) return;
      const token = { end: endSec, then };
      stopAtRef.current = token;
      v.muted = false;
      try { v.currentTime = startSec; } catch { /* ignore */ }
      if (mountedRef.current) setPlayingKind(kind);
      v.play().then(
        () => { if (stopAtRef.current === token) watchEnd(); },
        () => {
          if (stopAtRef.current !== token) return;
          stopAtRef.current = null;
          const seq = ++ttsSeqRef.current;
          speakSystem(fallbackText, itemRef.current.lang, () => {
            if (mountedRef.current && ttsSeqRef.current === seq) {
              setPlayingKind(null);
              then?.();
            }
          });
        },
      );
    };

    const v = videoRef.current;
    const expectedUrl = videoSrcFromPath(src.path);
    if (v && v.readyState >= 1 && v.getAttribute('src') === expectedUrl) {
      run();
    } else {
      pendingActionRef.current = run;
    }
  }, [stop, watchEnd]);

  const playOriginalNow = useCallback((src: DrillMediaSource | null) => {
    const cur = itemRef.current;
    if (src) {
      if (src.fullFile) {
        playSpan(src, 0, Number.POSITIVE_INFINITY, 'orig', cur.text);
      } else {
        const [from, to] = clipRangeForDrill(cur.start ?? 0, cur.end ?? 0, getAudioPaddingConfig());
        playSpan(src, from, to, 'orig', cur.text);
      }
      return;
    }
    stop();
    onBeforePlayRef.current?.();
    const seq = ++ttsSeqRef.current;
    if (mountedRef.current) setPlayingKind('orig');
    if (cur.kind === 'picture') {
      const done = () => {
        if (mountedRef.current && ttsSeqRef.current === seq) setPlayingKind(null);
      };
      loadClip(cur.text, cur.lang)
        .then(clip => {
          if (ttsSeqRef.current !== seq || !mountedRef.current) {
            releaseClip(clip);
            return;
          }
          // Paid TTS failed (clip.silent): stay silent, never the system voice (docs/tts-providers.md §3).
          if (!clip.url) {
            if (clip.silent) done();
            else speakSystem(cur.text, cur.lang, done);
            return;
          }
          if (ttsClipRef.current) releaseClip(ttsClipRef.current);
          ttsClipRef.current = clip;
          const a = (ttsAudioRef.current ??= new Audio());
          a.onended = done;
          a.onerror = done;
          a.src = clip.url;
          a.play().catch(() => {
            if (ttsSeqRef.current !== seq || !mountedRef.current) return;
            if (isCustomTtsActive()) done();
            else speakSystem(cur.text, cur.lang, done);
          });
        })
        .catch(() => {
          if (ttsSeqRef.current !== seq || !mountedRef.current) return;
          if (isCustomTtsActive()) done();
          else speakSystem(cur.text, cur.lang, done);
        });
      return;
    }
    speakSystem(cur.text, cur.lang, () => {
      if (mountedRef.current && ttsSeqRef.current === seq) setPlayingKind(null);
    });
  }, [playSpan, stop]);

  const playOriginal = useCallback(() => {
    if (sourceRef.current === undefined) {
      // 源还在异步查找中：记住这次播放请求，查完马上放
      pendingFlipPlayRef.current = true;
      return;
    }
    playOriginalNow(sourceRef.current);
  }, [playOriginalNow]);

  const playPrev = useCallback(() => {
    const cur = itemRef.current;
    if (!cur.prev) return;
    const src = sourceRef.current;
    const reFreeze = () => { if (!revealedRef.current) freezeFront(); };
    if (src && !src.fullFile) {
      // 上一句播放终点严格截在当前句 start，防止尾部留白或字幕重叠提前泄露答案开头
      const [from, to] = clipRangeForDrill(cur.prev.start, cur.prev.end, getAudioPaddingConfig(), cur.start);
      if (to > from && (src.offset === 0 || to > src.offset)) {
        playSpan(src, from, to, 'prev', cur.prev.text, reFreeze);
        return;
      }
    }
    stop();
    onBeforePlayRef.current?.();
    const seq = ++ttsSeqRef.current;
    if (mountedRef.current) setPlayingKind('prev');
    speakSystem(cur.prev.text, cur.lang, () => {
      if (mountedRef.current && ttsSeqRef.current === seq) setPlayingKind(null);
    });
  }, [freezeFront, playSpan, stop]);

  // 切卡时重新找源、加载图片并清掉上一张卡的播放
  useEffect(() => {
    stop();
    let cancelled = false;
    resolveDrillSource(item).then(res => {
      if (cancelled) return;
      setResolved({ sig: cardSig, source: res.source, missing: res.missing });
    });
    if (item.kind === 'picture' && item.pictureImage) {
      pictureFile(item.pictureImage)
        .then(path => {
          if (!cancelled) setPicResolved({ sig: cardSig, src: path ? videoSrcFromPath(path) : null });
        })
        .catch(() => {
          if (!cancelled) setPicResolved({ sig: cardSig, src: null });
        });
    } else {
      setPicResolved({ sig: cardSig, src: null });
    }
    return () => {
      cancelled = true;
      stop();
    };
  }, [cardSig, item, stop]);

  // 源就绪后：若翻面请求在等，立刻播原声；否则视频句题面定格开头一帧
  useEffect(() => {
    if (source === undefined) return;
    if (pendingFlipPlayRef.current) {
      pendingFlipPlayRef.current = false;
      playOriginalNow(source);
      return;
    }
    if (!revealed && source) {
      freezeFront();
    }
  }, [source, cardSig, revealed, freezeFront, playOriginalNow]);

  const onLoadedMetadata = useCallback(() => {
    const act = pendingActionRef.current;
    pendingActionRef.current = null;
    if (act) {
      act();
    } else if (!revealedRef.current) {
      freezeFront();
    }
  }, [freezeFront]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stop();
    };
  }, [stop]);

  const hasVideoVisual =
    !sourceMissing &&
    (item.kind === 'video' || (item.kind === 'starter' && !!source && !isAudioPath(source.path)));

  const pictureSrc =
    item.kind === 'picture' && picResolved?.sig === cardSig && picBrokenSig !== cardSig
      ? (picResolved.src ?? undefined)
      : undefined;
  const hasPictureVisual = item.kind === 'picture' && !!pictureSrc;
  const hasStageVisual = hasVideoVisual || hasPictureVisual;
  const onPictureError = useCallback(() => { setPicBrokenSig(cardSig); }, [cardSig]);

  const videoSrc = source?.path ? videoSrcFromPath(source.path) : undefined;

  return {
    videoRef,
    source,
    sourceMissing,
    videoSrc,
    hasVideoVisual,
    pictureSrc,
    hasPictureVisual,
    hasStageVisual,
    onPictureError,
    playingKind,
    onLoadedMetadata,
    playOriginal,
    playPrev,
    freezeFront,
    stop,
  };
}
