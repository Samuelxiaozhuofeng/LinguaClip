// 看剧页的主播放器：原片在 = 原来的 <video>；原片不在、只留原声（docs/keep-audio.md §5）= 片段媒体（utils/keptMedia.ts）
// 挂到同一个 videoRef 上，画面位置换成简洁的音频界面；保留了画面（§4.1）时显示这句的截图，或直接播视频片段。
// 不加载整集，也不弹找原片的对话框。
import React, { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { AudioLines } from 'lucide-react';
import { keptAudioPath, videoSrcFromPath } from '../utils/desktop';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { KeptMedia } from '../utils/keptMedia';
import { clipFor, shotAt, visualOf, type KeepVisualItem } from '../utils/keepVisual';
import { useT } from '../utils/i18n';

type Handlers = {
  onLoadedMetadata: () => void;
  onTimeUpdate: () => void;
  onPlay: (paused: boolean) => void;
  onPause: () => void;
  onEnded: () => void;
  onError: () => void;
  onClick: () => void;
};

const WatchMedia: React.FC<Handlers & {
  videoRef: RefObject<HTMLVideoElement>;
  path?: string;
  kept?: KeepAudioRow;
  title: string;
}> = ({ videoRef, path, kept, title, ...on }) => {
  if (!kept) {
    return (
      <video ref={videoRef} crossOrigin="anonymous" src={path ? videoSrcFromPath(path) : undefined} className="absolute inset-0 w-full h-full object-contain"
        onLoadedMetadata={on.onLoadedMetadata} onTimeUpdate={on.onTimeUpdate} onPlay={e => on.onPlay(e.currentTarget.paused)} onPause={on.onPause}
        onEnded={on.onEnded} onError={on.onError} onClick={on.onClick} />
    );
  }
  return <KeptSurface videoRef={videoRef} kept={kept} title={title} {...on} />;
};

const KeptSurface: React.FC<Handlers & { videoRef: RefObject<HTMLVideoElement>; kept: KeepAudioRow; title: string }> = ({ videoRef, kept, title, ...on }) => {
  const t = useT();
  const onRef = useRef(on);
  onRef.current = on;
  const box = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const visual = useMemo(() => visualOf(kept), [kept]);
  const video = visual && visual.mode !== 'shot' ? visual : null;
  const [shot, setShot] = useState<{ item: KeepVisualItem; url: string } | null>(null);
  const [shotBad, setShotBad] = useState<Set<string>>(() => new Set());
  const [picture, setPicture] = useState(false); // video level: a picture clip is really on screen (else the sound piece stands in)
  // Made here (not at render) so a dev double mount gets a fresh one. Before the page's own effects run:
  // they read videoRef.current on mount (exposure, Anki, shadowing). Its "metadata" (length) is the list's: known at once.
  useLayoutEffect(() => {
    const media = new KeptMedia(kept, async file => videoSrcFromPath(await keptAudioPath(file)), video
      ? { video: true, fileOf: seg => clipFor(video, seg)?.file ?? seg.file }
      : {});
    const ref = videoRef as React.MutableRefObject<HTMLVideoElement | null>;
    ref.current = media as unknown as HTMLVideoElement;
    if (video) {
      media.audio.className = 'absolute inset-0 w-full h-full object-contain';
      screen.current?.appendChild(media.audio); // the kept picture clip is the screen
    } else {
      box.current?.appendChild(media.audio); // in the page (hidden), like the <video> it stands in for
    }
    // A still per line: follow where the player is. Only the newest lookup may land (fast prev / next), none after cleanup.
    setShot(null);
    setShotBad(new Set());
    let alive = true, seq = 0, lastShot = '';
    const follow = () => {
      if (!visual || visual.mode !== 'shot') return;
      const it = shotAt(visual, kept.lines, media.currentTime);
      if (!it || it.file === lastShot) return;
      lastShot = it.file;
      const mine = ++seq;
      void keptAudioPath(it.file).then(
        p => { if (alive && mine === seq) setShot({ item: it, url: videoSrcFromPath(p) }); },
        () => { if (alive && mine === seq) { setShot(null); lastShot = ''; } },
      );
    };
    const onPicture = () => setPicture(media.picture);
    media.addEventListener('timeupdate', follow);
    media.addEventListener('seeked', follow);
    media.addEventListener('picturechange', onPicture);
    follow();
    onPicture();
    const map: [string, () => void][] = [
      ['timeupdate', () => onRef.current.onTimeUpdate()], ['play', () => onRef.current.onPlay(media.paused)],
      ['pause', () => onRef.current.onPause()], ['ended', () => onRef.current.onEnded()], ['error', () => onRef.current.onError()],
    ];
    map.forEach(([ev, fn]) => media.addEventListener(ev, fn));
    onRef.current.onLoadedMetadata();
    return () => {
      map.forEach(([ev, fn]) => media.removeEventListener(ev, fn));
      alive = false;
      media.removeEventListener('timeupdate', follow);
      media.removeEventListener('seeked', follow);
      media.removeEventListener('picturechange', onPicture);
      media.destroy();
      media.audio.remove();
      if (ref.current === (media as unknown as HTMLVideoElement)) ref.current = null;
    };
  }, [kept, videoRef, visual, video]);

  const still = shot && !shotBad.has(shot.item.file) ? shot : null;
  const kind = video ? (picture ? 'video' : undefined) : still ? 'shot' : undefined;
  // One stable box: the media element lives in it whatever is on screen. Video level falling back to a sound piece
  // (clip missing / broken on this computer) keeps the element mounted but hidden and shows the sound-only face.
  return (
    <div data-kept-surface="" data-kept-visual={kind} onClick={on.onClick}
      className={`absolute inset-0 ${kind ? 'bg-black' : 'flex flex-col items-center justify-center gap-3 px-8 text-center text-white/80'}`}>
      {video && <div ref={screen} className="absolute inset-0" hidden={!picture} />}
      {kind === 'shot' && still ? (
        <img src={still.url} alt={t('keep.shotAlt')} className="absolute inset-0 w-full h-full object-contain"
          onError={() => setShotBad(s => new Set(s).add(still.item.file))} />
      ) : !kind && (
        <>
          <AudioLines size={44} className="text-white/60" aria-hidden />
          <p className="text-lg font-medium text-white/90 max-w-[640px] truncate">{title}</p>
          <p className="text-sm">{t('keep.audioOnly')}</p>
          <p className="text-xs text-white/50">{t('keep.audioOnlyHint')}</p>
        </>
      )}
      <div ref={box} hidden />
    </div>
  );
};

export default WatchMedia;
