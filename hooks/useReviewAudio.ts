// 复习卡片音视频源定位、缺失重连、单句循环播控与单词发音。
import { useEffect, useRef, useState } from 'react';
import { PracticeMode } from '../types';
import { clipOf, useClip } from './useClip';
import { repointVideo, type ReviewCard } from '../utils/review';
import { patchVideoRecord } from '../utils/videoStorage';
import { getWordVoice } from '../utils/storage';
import { wordVoiceUrl } from '../utils/wordVoice';
import { pickVideoPath } from '../utils/desktop';
import { findSource, type Source } from '../utils/clips';
import { useLoop, getLoop, setLoopOn, loopMore, holdPageLoop, LOOP_GAP_MS } from '../utils/loop';
import type { DictLang } from '../utils/dictionary';
import { barePictureWord } from '../utils/picture/article';
import { loadWords, playSpan, useTimedWords } from '../utils/wordTimes';
import { locateWord, type WordSpot } from '../utils/wordAudio';

export interface ReviewAudioParams {
  card: ReviewCard | undefined;
  isWord: boolean;
  isPic: boolean;
  silent: boolean;
  expectAudio: boolean | undefined;
  mode: PracticeMode;
  dictLang: DictLang | null;
  listen?: boolean; // a listening card (docs/relisten.md 3b) plays its own line-then-parts sequence: no auto-play, no line loop here
}

export function useReviewAudio({ card, isWord, isPic, silent, expectAudio, mode, dictLang, listen = false }: ReviewAudioParams) {
  const [found, setFound] = useState<{ id: string; source: Source | null } | null>(null);
  const relinked = useRef(new Map<string, string>());
  const clip = useClip();

  const source = card && found?.id === card.id ? found.source : undefined; // undefined = still looking
  const path = source && source.path;

  // Line loop (docs/loop.md): a sentence card being typed replays after each play, until
  // it has played enough times; a one-word play resumes the loop without counting.
  const loop = useLoop();
  const plays = useRef(0);
  const loopTimer = useRef(0);
  const loopable = useRef(false);
  loopable.current = !!card && !isWord && !silent && !listen && mode === PracticeMode.INPUT;
  const clearLoop = () => { window.clearTimeout(loopTimer.current); loopTimer.current = 0; };
  useEffect(() => { plays.current = 0; clearLoop(); }, [card, mode]);
  useEffect(() => { const release = holdPageLoop(); return () => { release(); clearLoop(); }; }, []);
  const ended = (counted: boolean) => () => {
    if (counted) plays.current++;
    clearLoop();
    const ok = () => loopable.current && loopMore(plays.current);
    if (ok()) loopTimer.current = window.setTimeout(() => { if (ok() && clip.ref.current?.paused) playRef.current(); }, LOOP_GAP_MS);
  };

  const playCard = (then?: () => void, fromRatio?: number, toRatio?: number) => {
    if (!card || !source || isPic) return;
    clearLoop();
    if (!then && !isWord) {
      if (fromRatio === undefined) plays.current = 0; // a manual replay counts afresh
      then = ended(fromRatio === undefined || toRatio === undefined);
    }
    const [from, to] = clipOf(card);
    if (fromRatio === undefined) return clip.play(source, from, to, then);
    const [a, b] = playSpan(card.start, card.end, fromRatio, toRatio);
    clip.play(source, a, toRatio === undefined ? to : b, then);
  };

  const playRef = useRef(() => {});
  playRef.current = () => { const [from, to] = clipOf(card!); if (source) clip.play(source, from, to, ended(true)); };
  const toggleLoop = () => {
    const on = !getLoop().on;
    setLoopOn(on);
    if (on && loopable.current && clip.ref.current?.paused) playCard();
  };

  const timedWords = useTimedWords(card && !isPic ? card.videoId : undefined, card?.start ?? 0, card?.end ?? 0);
  // A word card's word alone (docs/word-audio.md): where it is, worked out per card.
  const [spot, setSpot] = useState<{ id: string; at: WordSpot | null } | null>(null);
  useEffect(() => {
    if (!card?.word || !isWord || isPic) return;
    let live = true;
    loadWords(card.videoId).then(w => { if (live) setSpot({ id: card.id, at: locateWord({ text: card.text, startTime: card.start, endTime: card.end }, card.word!, w) }); });
    return () => { live = false; };
  }, [card, isWord, isPic]);
  const wordAt = spot && card && spot.id === card.id ? spot.at : null;
  const now = useRef({ id: '', source, wordAt }); // the fallback plays where the word is by then, not at the click
  now.current = { id: card?.id ?? '', source, wordAt };
  const playWord = () => {
    if (!card?.word) return;
    const tts = isPic || getWordVoice() === 'tts';
    if (!tts && !(source && wordAt)) return;
    clearLoop();
    const id = card.id;
    clip.playVoice(tts ? wordVoiceUrl(card.word, card.videoId) : Promise.resolve(null), () => {
      const n = now.current;
      if (n.id === id && n.source && n.wordAt) clip.play(n.source, n.wordAt.from, n.wordAt.to);
      else if (tts && n.id === id) clip.speakText(barePictureWord(card.word!, card.videoId, dictLang), dictLang);
    });
  };

  // Find this card's file when it expects audio; silent cards skip file lookup completely.
  useEffect(() => {
    if (!card || expectAudio === undefined) return;
    if (!expectAudio) {
      setFound({ id: card.id, source: null });
      return;
    }
    let cancelled = false;
    const override = relinked.current.get(card.videoId);
    findSource(card, override).then(src => { if (!cancelled) setFound({ id: card.id, source: src }); }, () => { if (!cancelled) setFound({ id: card.id, source: null }); });
    return () => { cancelled = true; };
  }, [card, expectAudio]);
  // A word card stays silent until it is turned: the sound would give the answer away.
  useEffect(() => { if (path && !isWord && !silent && !listen) playCard(); }, [found]); // eslint-disable-line react-hooks/exhaustive-deps

  const relink = async () => {
    if (!card) return;
    const p = await pickVideoPath();
    if (!p) return;
    relinked.current.set(card.videoId, p);
    await patchVideoRecord(card.videoId, { videoPath: p }).catch(console.error); // the record may be gone; the cards still move
    await repointVideo(card.videoId, p).catch(console.error);
    setFound({ id: card.id, source: { path: p, offset: 0 } });
  };

  const videoPathOf = (c: ReviewCard) => relinked.current.get(c.videoId) ?? c.videoPath;
  const canPlayWord = Boolean((source && wordAt) || isPic || getWordVoice() === 'tts');

  return {
    clip, source, path, loop, timedWords, clearLoop, playCard, toggleLoop, playWord, canPlayWord, relink, videoPathOf,
  };
}
