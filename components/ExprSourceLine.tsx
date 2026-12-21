// 写一句批改后的「字幕原句」（docs/expr-write.md「反馈」）：只在批改后挂载（作答前绝不出现），原句里标出这个说法；
// 来源素材还在且有媒体时按需「听原声」（只放这一行的时段，到点停）/「看片段」（展开小画面放同一时段）。
// 独立播放器：不写观看进度、学习时长或曝光；听原声和看片段互斥（先停旧的、放掉它的控制器再放新的）；卸载（换题、离开、收起反馈）即停。
import React, { useEffect, useRef, useState } from 'react';
import { Film, Play, Square } from 'lucide-react';
import { Btn } from './ui';
import { PickText } from './ExprWritePicks';
import { useT } from '../utils/i18n';
import { loadMaterials } from '../utils/speakDrill/exprMaterials';
import { resolveSource } from '../utils/speakDrill/exprEdit';
import { playClipOn } from '../utils/speakDrill/turnPlayback';
import type { TurnClip } from '../utils/speakDrill/turnPlan';
import type { ExprSource } from '../utils/speakDrill/exprModel';

type Media = { src: string; clip: TurnClip; video: boolean; text: string; at: number };

// Where the source line is now, with its own time span — null when the material is gone, has no media, or the line moved.
async function mediaOf(s: ExprSource): Promise<Media | null> {
  const m = (await loadMaterials([s.videoId], false)).get(s.videoId);
  if (!m?.src) return null;
  const pos = resolveSource(s, m);
  const l = pos ? m.lines[pos.line] : null;
  if (!pos || !l || !(l.end > l.start)) return null;
  return { src: m.src, clip: { start: l.start, stop: l.end }, video: m.video, text: l.text, at: pos.at };
}

export const ExprSourceLine: React.FC<{ source: ExprSource }> = ({ source }) => {
  const t = useT();
  const [media, setMedia] = useState<Media | null>(null);
  const [playing, setPlaying] = useState<'audio' | 'video' | null>(null);
  const [open, setOpen] = useState(false);
  const [fail, setFail] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const ac = useRef<AbortController | null>(null);

  useEffect(() => {
    let live = true;
    mediaOf(source).then(m => { if (live) setMedia(m); }).catch(() => { /* text only */ });
    return () => { live = false; };
  }, [source]);
  const stop = () => {
    ac.current?.abort(); ac.current = null;
    const a = audio.current;
    if (a) { a.pause(); a.removeAttribute('src'); a.load(); audio.current = null; }
    video.current?.pause();
    setPlaying(null);
  };
  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps

  // One player at a time: whatever was playing is aborted (its clip run releases and pauses its element) before this one starts.
  const run = (el: HTMLMediaElement, kind: 'audio' | 'video') => {
    if (!media) return;
    ac.current?.abort();
    if (kind === 'video') { const a = audio.current; if (a) { a.pause(); a.removeAttribute('src'); a.load(); audio.current = null; } }
    else video.current?.pause();
    const mine = new AbortController();
    ac.current = mine;
    setFail(false);
    setPlaying(kind);
    void playClipOn(el, media.clip, mine.signal).then(ok => {
      if (ac.current !== mine) return;
      ac.current = null;
      setPlaying(null);
      if (!ok && !mine.signal.aborted) setFail(true);
    });
  };
  const listen = () => {
    if (playing) { stop(); return; }
    if (!media) return;
    stop();
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.src = media.src;
    audio.current = el;
    run(el, 'audio');
  };
  const toggleWatch = () => {
    if (open) { stop(); setOpen(false); return; }
    stop();
    setOpen(true);
  };
  useEffect(() => { if (open && video.current) run(video.current, 'video'); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const replay = () => { stop(); if (video.current) run(video.current, 'video'); }; // the clip again: the 听原声 audio stops first

  const text = media?.text ?? source.text;
  const at = media ? media.at : source.at;
  return (
    <div data-ew-source className="flex flex-col gap-2">
      <p className="font-serif text-[16px] leading-snug text-ink"><PickText text={text} mark={at >= 0 && source.len > 0 ? { at, len: source.len } : undefined} /></p>
      {media && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Btn size="sm" flat onClick={listen} data-ew-listen disabled={playing === 'video'}>
            {playing === 'audio' ? <><Square size={12} /> {t('ew.stop')}</> : <><Play size={12} /> {t('ew.listen')}</>}
          </Btn>
          {media.video && (
            <Btn size="sm" flat onClick={toggleWatch} data-ew-watch aria-expanded={open}>
              <Film size={13} /> {t(open ? 'ew.hideClip' : 'ew.watch')}
            </Btn>
          )}
          {fail && <span role="status" className="text-xs text-mute">{t('ew.clipFail')}</span>}
        </div>
      )}
      {open && media && (
        <div className="relative rounded-lg overflow-hidden bg-black max-w-sm">
          <video ref={video} src={media.src} crossOrigin="anonymous" preload="auto" playsInline className="block w-full aspect-video object-contain" />
          {playing !== 'video' && (
            <button type="button" onClick={replay} data-ew-replay aria-label={t('ew.watch')}
              className="absolute inset-0 flex items-center justify-center text-white/90 hover:text-white">
              {fail ? null : <Play size={26} />}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
