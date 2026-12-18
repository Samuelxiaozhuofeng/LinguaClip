// 手机「标记回听」的播放（docs/keep-audio.md §8）：一次放一个原声片段里的一句（片段内秒 = 原片秒 − 片段起点），
// 换片段就重载。走现有播放引擎（安卓 Media3 与它的音频焦点；网页版 <audio>）。mediaId 用 kept: 前缀——
// 不是任何素材 id，Media3 记下的位置不会被当成整集进度写回。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AUDIO_ENGINE_PLATFORM, createAudioEngine, resolveAudioSource, type AudioEngine } from '../platform/audioEngine';

export interface KeptPlayer {
  play: (path: string, from: number, to: number) => void;
  replay: () => void;
  stop: () => void;
  setRate: (r: number) => void;
  rate: number;
  playing: boolean;
  error: string;
  bindAudio: (el: HTMLAudioElement | null) => void;
}

export function useKeptPlayer(title: string): KeptPlayer {
  const engine = useRef<AudioEngine | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const loaded = useRef<{ path: string; ready: boolean } | null>(null);
  const pending = useRef<{ from: number; to: number } | null>(null);
  const last = useRef<{ path: string; from: number; to: number } | null>(null);
  const rateRef = useRef(1);
  const [rate, setRateState] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');

  const go = useCallback((from: number, to: number) => {
    const eng = engine.current;
    if (!eng) return;
    eng.seek(Math.max(0, from), false);
    eng.holdAt(to);
    eng.play();
  }, []);

  const dispose = useCallback(() => {
    const eng = engine.current;
    engine.current = null;
    loaded.current = null;
    if (!eng) return;
    if (AUDIO_ENGINE_PLATFORM === 'android') void eng.pause();
    eng.dispose();
  }, []);

  const play = useCallback((path: string, from: number, to: number) => {
    last.current = { path, from, to };
    setError('');
    if (loaded.current?.path === path && engine.current) {
      if (loaded.current.ready) go(from, to);
      else pending.current = { from, to };
      return;
    }
    dispose();
    const eng = createAudioEngine({
      onState: st => setPlaying(st.playing),
      onLoaded: () => {
        if (engine.current !== eng) return;
        if (loaded.current) loaded.current.ready = true;
        const p = pending.current;
        pending.current = null;
        if (p) go(p.from, p.to);
      },
      onHoldEnd: () => setPlaying(false),
      onError: code => setError(code || 'error'),
    });
    engine.current = eng;
    loaded.current = { path, ready: false };
    pending.current = { from, to };
    if (audio.current) eng.attachElement(audio.current);
    resolveAudioSource(path).then(
      source => {
        if (engine.current !== eng) return;
        return eng.load({
          source, mediaId: `kept:${path.split('/').pop() ?? path}`, title, artist: '', startSec: Math.max(0, from),
          autoPlay: false, rate: rateRef.current, cues: [], stopsSec: [],
        });
      },
      (e: unknown) => { if (engine.current === eng) setError(e instanceof Error ? e.message : String(e)); },
    );
  }, [dispose, go, title]);

  useEffect(() => dispose, [dispose]);

  const replay = useCallback(() => { const l = last.current; if (l) play(l.path, l.from, l.to); }, [play]);
  const stop = useCallback(() => { pending.current = null; void engine.current?.pause(); }, []);
  const setRate = useCallback((r: number) => { rateRef.current = r; setRateState(r); engine.current?.setRate(r); }, []);
  const bindAudio = useCallback((el: HTMLAudioElement | null) => { audio.current = el; engine.current?.attachElement(el); }, []);
  return { play, replay, stop, setRate, rate, playing, error, bindAudio };
}

/** 网页版引擎要的隐藏 <audio>；安卓（Media3）什么都不渲染。 */
export const KeptAudio: React.FC<{ player: KeptPlayer }> = ({ player }) =>
  AUDIO_ENGINE_PLATFORM === 'web' ? React.createElement('audio', { ref: player.bindAudio, preload: 'auto' }) : null;
