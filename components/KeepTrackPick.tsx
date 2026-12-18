// 单集「保留原声，释放空间」预检里的音轨选择（docs/keep-audio.md §6「多音轨」）：原片有多条音轨时列出来（序号 · 语言 · 编码 · 声道），
// 选中的音轨进计划、覆盖需求指纹与授权；「试听」从这条音轨切 6 秒（首个要保留的句子附近）播放，听完 / 关掉清掉临时文件。
import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Play, Square } from 'lucide-react';
import { Btn, inputCls } from './ui';
import { useT } from '../utils/i18n';
import type { KeepPreflight } from '../utils/keepAudioPreflight';
import { dropTrackSamples, trackSample } from '../utils/keepAudioReleaseRun';

const SAMPLE = 6;

const KeepTrackPick: React.FC<{ pf: KeepPreflight; onPick: (track: number) => void }> = ({ pf, onPick }) => {
  const t = useT();
  const audio = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'playing' | 'fail'>('idle');
  const stop = () => { audio.current?.pause(); setState('idle'); void dropTrackSamples(); };
  useEffect(() => () => { audio.current?.pause(); void dropTrackSamples(); }, []);
  if (pf.tracks.length < 2 || pf.track === null) return null;

  const listen = async () => {
    if (!pf.path || !pf.ident || pf.track === null) return;
    const first = pf.plan?.lines[0];
    const from = Math.max(0, (first?.start ?? 30) - 0.35);
    setState('loading');
    try {
      const url = await trackSample(pf.path, pf.ident, pf.track, from, from + SAMPLE);
      const a = audio.current ??= new Audio();
      a.src = url;
      a.onended = stop;
      setState('playing');
      await a.play();
    } catch (e) {
      console.error('[keepAudio] track sample:', e);
      setState('fail');
      void dropTrackSamples();
    }
  };

  return (
    <div className="rounded-xl bg-shade/60 px-3.5 py-3 space-y-2" data-keep-tracks="">
      <p className="text-[13px]">{t('keepRel.tracksHint', { n: pf.tracks.length })}</p>
      <div className="flex flex-wrap items-center gap-2">
        <select className={`${inputCls} !w-64`} aria-label={t('keepRel.track')} value={pf.track} data-keep-track=""
          onChange={e => { stop(); onPick(Number(e.target.value)); }}>
          {pf.tracks.map(tr => (
            <option key={tr.index} value={tr.index}>
              {t('keepRel.trackOpt', { n: tr.index + 1, lang: tr.lang ?? '—', codec: tr.codec, ch: tr.ch ?? '?' })}{tr.default ? ` · ${t('keepRel.trackDefault')}` : ''}
            </option>
          ))}
        </select>
        <Btn size="sm" onClick={() => { if (state === 'playing') stop(); else void listen(); }} disabled={state === 'loading'} data-keep-track-listen="">
          {state === 'loading' ? <Loader2 size={13} className="animate-spin" /> : state === 'playing' ? <Square size={13} /> : <Play size={13} />}
          {state === 'playing' ? t('keepRel.stop') : t('keepRel.trackListen')}
        </Btn>
        {state === 'fail' && <span className="text-xs text-accent" role="status">{t('keepRel.trackListenFail')}</span>}
      </div>
    </div>
  );
};

export default KeepTrackPick;
