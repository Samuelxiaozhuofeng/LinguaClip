// 本集词组的共享读取：读完整文件、订阅同一个在途整理任务（docs/phrases.md），阅读器可按需开任务，看剧 / 精听只读不发请求。
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { VideoRecord } from '../types';
import { canCloze } from '../utils/aiDrills';
import { useLang } from '../utils/i18n';
import { keywordLines } from '../utils/keywordPrep';
import {
  openPhraseJob, phraseJobState, phrasesOn, preparePhrases, readPhrases, subscribePhraseJob, timedOf,
  type PhraseStatus, type Phrases,
} from '../utils/phrasePrep';

export type EpisodePhrases = {
  data: Phrases | null; // null: none to show (yet)
  status: PhraseStatus | 'off';
  unsaved: boolean; // found, but the file could not be written
  foreign: boolean; // the meanings are in another interface language: places only
  retry: () => void; // "find them now" after the background cap stopped it (not under the cap)
  relang: () => void; // redo in the current interface language (replaces the file)
};

// start: the reader opens a job when nothing is saved (as the user opening it). Watch / listen pass
// false: they only read the file and follow a job someone else started — never a request of their own.
export function useEpisodePhrases(record: VideoRecord, start: boolean): EpisodePhrases {
  const lang = useLang();
  const on = phrasesOn();
  const { id, subtitleText } = record;
  const timed = useMemo(() => timedOf(keywordLines(subtitleText)), [subtitleText]);
  const job = useSyncExternalStore(useCallback(cb => subscribePhraseJob(id, cb), [id]), () => phraseJobState(id));
  const [saved, setSaved] = useState<Phrases | null>(null);
  const jobData = job && job.timed === timed ? job.data : null;

  useEffect(() => {
    setSaved(null);
    if (!on) return;
    let live = true;
    readPhrases(id, subtitleText).then(file => {
      if (!live) return;
      setSaved(file);
      if (file || !start || !canCloze()) return;
      openPhraseJob(id, subtitleText).catch(console.error);
    });
    return () => { live = false; };
  }, [id, subtitleText, timed, on, start, lang]);

  // A job that just finished wrote the file: the in-memory copy is the same, use it.
  const data = on ? jobData ?? saved : null;
  const status: EpisodePhrases['status'] = !on ? 'off'
    : data ? (data.items.length ? 'ready' : 'empty')
      : job && job.timed === timed ? job.status : 'idle';
  const retry = useCallback(() => { preparePhrases(id, subtitleText, { urgent: true }).catch(console.error); }, [id, subtitleText]);
  const relang = useCallback(() => { preparePhrases(id, subtitleText, { urgent: true, redo: true }).catch(console.error); }, [id, subtitleText]);
  return {
    data, status, unsaved: !!job && job.timed === timed && job.unsaved,
    foreign: !!data && data.lang !== lang, retry, relang,
  };
}
