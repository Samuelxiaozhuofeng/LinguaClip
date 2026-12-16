// The small player under review cards, the lookup panel and keyword cards: a stretch of the video, or a read-aloud URL.
import React, { useEffect, useRef, useState } from 'react';
import type { ReviewCard } from '../utils/review';
import { getAudioPaddingConfig } from '../utils/storage';
import { videoSrcFromPath } from '../utils/desktop';
import { exposureBreak } from '../utils/exposure';
import type { Source } from '../utils/clips';
import { isCustomTtsActive } from '../utils/tts/route';
import { createSoundOwner, type SoundOwner } from '../utils/listenGuard';

// The line's audio with the user's lead-in / tail padding.
export const clipOf = (c: ReviewCard): [number, number] => {
  const { startPadding, endPadding } = getAudioPaddingConfig();
  return [Math.max(0, c.start - startPadding / 1000), c.end + endPadding / 1000];
};

// One <video> that plays a stretch and stops; keeps its src while the path stays the same.
export const useClip = () => {
  const ref = useRef<HTMLVideoElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const srcRef = useRef<string | null>(null);
  const pending = useRef<(() => void) | null>(null);
  const raf = useRef(0);
  const stopAt = useRef<{ end: number; then?: (played: boolean) => void } | null>(null);
  const voice = useRef<HTMLAudioElement | null>(null); // a read-aloud word (utils/wordVoice.ts)
  const sysActive = useRef(false); // system speechSynthesis fallback started by this player
  const asked = useRef(0); // bumped by every stop: a read-aloud still on its way is then dropped
  const alive = useRef(true);
  const owner = useRef(createSoundOwner()).current; // who made the sound now playing (the listen strip vs the word's speaker)

  const stop = () => {
    asked.current++;
    owner.clear();
    voice.current?.pause();
    if (sysActive.current && typeof speechSynthesis !== 'undefined') {
      sysActive.current = false;
      speechSynthesis.cancel();
    }
    cancelAnimationFrame(raf.current);
    stopAt.current = null;
    pending.current = null;
    if (ref.current) { ref.current.pause(); ref.current.playbackRate = 1; } // a slowed stretch never leaks into the next one
  };
  // Pause and drop a start still waiting for the video to load (it must not play later behind an overlay).
  // true = one was waiting: the clip never started.
  const hold = () => { const waiting = !!pending.current; pending.current = null; ref.current?.pause(); return waiting; };
  const watch = () => {
    raf.current = requestAnimationFrame(() => {
      const v = ref.current, s = stopAt.current;
      if (!v || !s) return;
      if (v.currentTime >= s.end || v.ended) { stop(); s.then?.(true); } else watch();
    });
  };
  // `from` / `to` are times in the source video; a card's own clip starts `offset` seconds in.
  // `then(played)`: the stretch ran to its end (true) or could not start (false: blocked playback).
  // `rate`: this stretch only (the listen strip's 0.75× / 0.5×); back to 1 once it stops. `who`: see owner.
  const play = ({ path, offset }: Source, from: number, to: number, then?: (played: boolean) => void, rate = 1, who: SoundOwner = 'say') => {
    from = Math.max(0, from - offset);
    to -= offset;
    stop();
    owner.start(who);
    const go = () => {
      const v = ref.current;
      if (!v) return;
      const token = { end: to, then };
      stopAt.current = token;
      exposureBreak(v); // a tracked player (the reader's): the jump is never counted as heard
      v.currentTime = from;
      v.playbackRate = rate;
      // Blocked playback still moves on, so an auto-advance never hangs.
      v.play().then(watch, () => { if (stopAt.current === token) { stop(); then?.(false); } });
    };
    if (path === srcRef.current && ref.current && ref.current.readyState >= 1) go();
    else { pending.current = go; srcRef.current = path; setSrc(path); }
  };
  // A read-aloud word: plays `url` when it comes, else (none / failed to play) `fallback`.
  // Any stop meanwhile (next card, close, another sound) or unmounting = silence.
  const playVoice = async (url: Promise<string | null>, fallback: () => void) => {
    stop();
    owner.start('say');
    let me = asked.current;
    const u = await url;
    if (me !== asked.current || !alive.current) return;
    if (u) {
      stop();
      owner.start('say');
      me = asked.current;
      const a = (voice.current ??= new Audio());
      a.src = u;
      if (await a.play().then(() => true, () => false)) return;
      if (me !== asked.current || !alive.current) return;
    }
    fallback();
  };
  // System voice as the read-aloud's stand-in. Paid TTS mode: never another voice — stay silent (docs/tts-providers.md §3).
  const speakText = (text: string, lang?: string | null) => {
    const clean = text.trim();
    if (!clean || typeof speechSynthesis === 'undefined' || isCustomTtsActive()) return;
    stop();
    owner.start('say');
    const u = new SpeechSynthesisUtterance(clean);
    if (lang) u.lang = lang;
    sysActive.current = true;
    u.onend = () => { sysActive.current = false; };
    u.onerror = () => { sysActive.current = false; };
    speechSynthesis.speak(u);
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; stop(); }; }, []);

  const onLoadedMetadata = () => { const go = pending.current; pending.current = null; go?.(); };
  const video = (className: string) => (
    <video ref={ref} crossOrigin="anonymous" src={src ? videoSrcFromPath(src) : undefined} onLoadedMetadata={onLoadedMetadata} className={className} />
  );
  return { play, playVoice, speakText, stop, hold, video, ref, owner };
};
