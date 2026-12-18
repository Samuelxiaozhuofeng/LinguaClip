// 阅读器纯文朗读与有声化升级：离线点读语音合成、音频缺失/升级进度与状态提示。
import { useCallback, useEffect, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import type { TtsArticleProgress } from '../utils/desktop';
import type { DictLang } from '../utils/dictionary';
import { useT } from '../utils/i18n';
import { upgradeArticleToAudio } from '../utils/importArticle';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { useReaderKept } from './useReaderKept';

export type ReaderStatusMsg = { kind: 'ok' | 'err'; text: string };

export function useReaderAudio(opts: {
  record: VideoRecord;
  lineCount: number;
  dictLang: DictLang | null;
  hasMedia: boolean;
  onListen: (line: Subtitle) => void;
  kept?: KeepAudioRow; // original gone: kept original sound per covered line, else a labelled synthetic voice (useReaderKept)
  stopPlayer: () => void;
}) {
  const { record, lineCount, dictLang, hasMedia, onListen, kept, stopPlayer } = opts;
  const t = useT();
  const [ttsBusy, setTtsBusy] = useState(false);
  const [ttsProg, setTtsProg] = useState<TtsArticleProgress | null>(null);
  const [ttsMsg, setTtsMsg] = useState<ReaderStatusMsg | null>(null);

  useEffect(() => () => { if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel(); }, []);

  const speakLine = useCallback((line: Subtitle) => {
    if (typeof speechSynthesis === 'undefined') return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(line.text);
    if (dictLang) u.lang = dictLang;
    speechSynthesis.speak(u);
  }, [dictLang]);

  const keptVoice = useReaderKept({ kept, lang: dictLang, onOriginal: onListen, stopPlayer, say: setTtsMsg });
  const listenLine = useCallback((line: Subtitle) => {
    if (hasMedia) onListen(line); else if (!keptVoice.listen(line)) speakLine(line);
  }, [hasMedia, onListen, speakLine, keptVoice]);

  const generateAudio = async () => {
    if (ttsBusy) return;
    setTtsBusy(true);
    setTtsMsg(null);
    setTtsProg({ done: 0, total: lineCount });
    try {
      await upgradeArticleToAudio(record, undefined, setTtsProg);
      setTtsMsg({ kind: 'ok', text: t('reader.genAudioDone') });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setTtsMsg({ kind: 'err', text: t('reader.genAudioFailed', { detail }) });
    } finally {
      setTtsBusy(false);
      setTtsProg(null);
    }
  };

  return { ttsBusy, ttsProg, ttsMsg, setTtsMsg, listenLine, listenKind: keptVoice.kindOf, generateAudio };
}
