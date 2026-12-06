// 复习卡片元信息准备：日语分词就绪、词典语种判定、原素材记录与前后句上下文、有无音频判定。
import { useEffect, useMemo, useState } from 'react';
import type { VideoRecord } from '../types';
import type { ReviewCard } from '../utils/review';
import { cardHasAudio } from '../utils/mediaKind';
import { getVideoFromDB } from '../utils/fileSystemAccess';
import { parseSRT } from '../utils/srtParser';
import { detectLang, type DictLang } from '../utils/dictionary';
import type { DeckLang } from '../utils/deckLang';
import { hasKana, jaReady, useJaVersion } from '../utils/japanese';
import { settleSplits } from '../utils/jaSegments';
import { aroundOf } from './useLookup';
import { isPictureId } from '../utils/picture/ids';

export function useReviewCardMeta(
  queue: ReviewCard[],
  card: ReviewCard | undefined,
  langOf?: (c: ReviewCard) => DeckLang,
) {
  // Japanese cards split as on the practice page: the dictionary plus each video's AI check.
  // A card keeps the split it opened with. A Japanese queue shows no boxes until
  // the dictionary and every video's saved splits are read, all at once, so no
  // split lands under the user's fingers; a dictionary downloaded meanwhile
  // (from the practice page underneath) re-reads them.
  const jaVersion = useJaVersion();
  const jaOn = jaReady();
  const hasJa = useMemo(() => queue.some(c => hasKana(c.text)), [queue]);
  const [settled, setSettled] = useState<{ queue: ReviewCard[]; n: number } | null>(null);
  useEffect(() => {
    if (!hasJa) return;
    let live = true;
    const byVideo = new Map<string, string[]>();
    for (const c of queue) if (hasKana(c.text)) byVideo.set(c.videoId, [...byVideo.get(c.videoId) ?? [], c.text]);
    Promise.all([...byVideo].map(([id, texts]) => settleSplits(id, texts).catch(() => {})))
      .then(() => { if (live) setSettled(s => ({ queue, n: (s?.n ?? 0) + 1 })); });
    return () => { live = false; };
  }, [queue, hasJa, jaOn]);
  const splitsReady = !hasJa || settled?.queue === queue;
  const splitVersion = useMemo(() => jaVersion, [card?.id, settled]); // eslint-disable-line react-hooks/exhaustive-deps

  // Words in the answer can be looked up, and kept, as on the practice page (no Anki: that records off the practice video).
  const dictLang: DictLang | null = useMemo(() => {
    const l = card && langOf ? langOf(card) : undefined;
    return l ? (l === 'other' ? null : l) : detectLang(queue.map(c => c.text));
  }, [queue, card, langOf]);

  // The source record (for cardHasAudio silent recall detection) and surrounding lines for AI context.
  const [around, setAround] = useState('');
  const [cardRec, setCardRec] = useState<{ id: string; rec: VideoRecord | null } | null>(null);
  useEffect(() => {
    let live = true;
    setAround('');
    if (!card) return;
    if (!card.videoId) {
      setCardRec({ id: card.id, rec: null });
      return;
    }
    getVideoFromDB(card.videoId).then(r => {
      if (!live) return;
      const rec = (r as VideoRecord | null) ?? null;
      setCardRec({ id: card.id, rec });
      const lines = rec && !isPictureId(card.videoId) ? [...parseSRT(rec.subtitleText)].sort((a, b) => a.startTime - b.startTime) : [];
      setAround(lines.length ? aroundOf(lines, lines.findIndex(l => Math.abs(l.startTime - card.start) < 0.01)) : '');
    }).catch(() => { if (live) setCardRec({ id: card.id, rec: null }); });
    return () => { live = false; };
  }, [card?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const recReady = !!card && cardRec?.id === card.id;
  const expectAudio = recReady ? cardHasAudio(card!, cardRec.rec) : undefined;
  const silent = expectAudio === false;

  return { splitsReady, splitVersion, dictLang, around, cardRec, expectAudio, silent };
}
