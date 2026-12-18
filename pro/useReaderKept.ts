// 读字幕在原片不在、只留原声时的「这句怎么出声」（docs/keep-audio.md §5「读字幕」）：覆盖行放已保存的原声；
// 其余句子只在用户点了才用标准发音合成（utils/speech.ts，走现有朗读设置；付费发音坏了不换别的声音），
// 失败只提示，不挡收藏和阅读。合成语音不写进清单、不算原声、不记听懂。
import { useCallback, useEffect, useRef } from 'react';
import type { Subtitle } from '../types';
import type { DictLang } from '../utils/dictionary';
import { coveredLine } from '../utils/keepAudioCapsPure';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { loadClip, playClip, releaseClip, stopClip, type Clip } from '../utils/speech';
import { useT } from '../utils/i18n';
import type { ReaderStatusMsg } from './useReaderAudio';

export function useReaderKept(o: {
  kept?: KeepAudioRow;
  lang: DictLang | null;
  onOriginal: (line: Subtitle) => void; // the small player, from the kept sound
  stopPlayer: () => void;
  say: (msg: ReaderStatusMsg | null) => void;
}) {
  const t = useT();
  const oRef = useRef(o);
  oRef.current = o;
  const cache = useRef(new Map<number, Clip>()); // this visit only: a line asked twice is not synthesised twice
  const asked = useRef(0);
  useEffect(() => () => { asked.current++; stopClip(); cache.current.forEach(releaseClip); cache.current.clear(); }, []);

  const kindOf = useCallback((line: Subtitle): 'orig' | 'synth' | undefined => {
    const k = oRef.current.kept;
    if (!k) return undefined;
    return coveredLine(k, line.startTime, line.endTime, line.text) ? 'orig' : 'synth';
  }, []);

  const synth = useCallback(async (line: Subtitle) => {
    const me = ++asked.current;
    const { stopPlayer, say, lang } = oRef.current;
    stopPlayer();
    stopClip();
    say(null);
    try {
      let clip = cache.current.get(line.id);
      if (!clip) {
        clip = await loadClip(line.text, lang ?? 'en');
        if (clip.url || !clip.silent) cache.current.set(line.id, clip);
      }
      if (me !== asked.current) return;
      if (clip.silent) { say({ kind: 'err', text: t('reader.synthOff') }); return; }
      playClip(clip);
    } catch (e) {
      console.error('[reader] synthetic voice failed:', e);
      if (me === asked.current) say({ kind: 'err', text: t('reader.synthFailed') });
    }
  }, [t]);

  /** null = not this mode (the caller's own way). */
  const listen = useCallback((line: Subtitle): boolean => {
    const kind = kindOf(line);
    if (!kind) return false;
    if (kind === 'orig') { asked.current++; stopClip(); oRef.current.onOriginal(line); }
    else void synth(line);
    return true;
  }, [kindOf, synth]);

  return { kindOf, listen };
}
