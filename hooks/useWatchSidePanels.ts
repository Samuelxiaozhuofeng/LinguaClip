// 看剧页查词、AI 追问、字幕纠错与单词收藏 / 发 Anki 编排（从 WatchPage 拆出，保持 WatchPage ≤ 500 行）。
import { useRef, useState, type RefObject } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { aiNoteOf, type DefinitionState } from '../components/DefinitionPanel';
import type { Looked } from '../components/WatchSummary';
import type { TutorTarget } from '../components/AiTutorDrawer';
import type { ApplyLineEditResult } from '../components/SubtitleEditModal';
import { aroundOf } from './useLookup';
import type { DictLang } from '../utils/dictionary';
import { surroundingLines } from '../utils/aiTutor';
import { exposureBreak } from '../utils/exposure';
import { saveWordGuarded } from '../utils/storyStudio';
import { useCachedTrans, useWatchTransHint } from './useCachedTrans';
import { patchTransCacheOnTextEdit } from '../pro/transPrep';
import type { DictKey } from '../utils/i18n';
import { listenSel, sendListen, setListenHost } from './useListenSel';
import { dragCancelResumes, lineWordGate } from '../utils/listenGuard';

export function useWatchSidePanels(opts: {
  record: VideoRecord;
  dictLang: DictLang | null;
  lines: Subtitle[];
  lineTexts: string[];
  target: Subtitle | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  busy: () => boolean;
  summary: boolean;
  gapLine: () => number;
  clearLoopGap: () => void;
  loopOnRef: RefObject<boolean>;
  seek: (sec: number, play?: boolean, keepPlays?: boolean) => void;
  resumeAfter: { current: boolean };
  resumeLoopAt: { current: number };
  markReplayActiveRef: { current: boolean };
  onMarkReplayHelped: (forId?: string | null) => string | null; // marks the replay line helped (only mark `forId` if given); its id
  onNoteLooked: (line: Subtitle, word: string) => void;
  def: DefinitionState;
  lookup: (word: string, sentence?: string, around?: string) => void | Promise<void>;
  closeDef: () => void;
  handleWordToAnki: (word: string, definition: string, line: Subtitle, example?: string) => Promise<void>;
  wordRecording: { current: boolean };
  tutorTarget: TutorTarget | null;
  setTutorTarget: (t: TutorTarget | null) => void;
  editIndex: number | null;
  setEditIndex: (i: number | null) => void;
  watchTrans: boolean;
  setWatchTrans: (on: boolean) => void;
  onSavedSubEdit: (subtitleText: string, subsAt: number) => void;
  say: (key: DictKey) => void;
  sayText: (msg: string) => void;
  alreadyInDeckMsg: string;
}) {
  const [looked, setLooked] = useState<Looked[]>([]);
  const lookLine = useRef<Subtitle | null>(null);
  const lookMark = useRef<string | null>(null); // mark replay: the mark the card was opened on
  // The lookup card's listen strip: silent while an Anki clip is cut; a play in mark replay = the mark looked up on was
  // helped (never the next one); before replay moves the main video, the card's whole player (strip, speaker, a read-aloud
  // on its way) stops there and then, and the card closes.
  setListenHost({
    busy: opts.busy,
    used: () => { if (opts.markReplayActiveRef.current && lookMark.current) opts.onMarkReplayHelped(lookMark.current); },
    replaying: () => opts.markReplayActiveRef.current,
    yieldToMain: () => { if (opts.def.word !== null) { sendListen('release'); closeLookup(); } },
  });
  const { lines: cachedTrans, loaded: transLoaded } = useCachedTrans(opts.record.id, opts.lineTexts, opts.watchTrans);
  const { arm: armTransHint } = useWatchTransHint({
    recordId: opts.record.id, enabled: opts.watchTrans, loaded: transLoaded, cachedTrans,
    totalLines: opts.lineTexts.length, say: opts.say,
  });
  const toggleBilingual = () => {
    const next = !opts.watchTrans;
    if (next) armTransHint();
    opts.setWatchTrans(next);
  };

  const pauseForLookup = () => {
    const loopIdx = opts.gapLine();
    const inGap = loopIdx >= 0;
    opts.clearLoopGap();
    const v = opts.videoRef.current;
    if (v && (!v.paused || inGap) && !opts.busy()) {
      opts.resumeAfter.current = true;
      if (inGap) opts.resumeLoopAt.current = loopIdx;
      v.pause();
    }
  };

  const unpause = () => {
    const loopIdx = opts.resumeLoopAt.current;
    opts.resumeLoopAt.current = -1;
    const shouldResume = opts.resumeAfter.current;
    opts.resumeAfter.current = false;
    if (!shouldResume || opts.summary) return;
    if (loopIdx >= 0 && opts.loopOnRef.current && opts.lines[loopIdx]) {
      opts.seek(opts.lines[loopIdx].startTime, true, true);
    } else {
      opts.videoRef.current?.play().catch(() => {});
    }
  };

  // Mark replay line: a word pressed pauses the replay (never while an Anki clip is cut off the playing video).
  const pressReplayWord = () => { if (lineWordGate(true, opts.busy()) === 'replay') opts.videoRef.current?.pause(); };
  const onWord = (word: string, line: Subtitle, fromList = false) => {
    const gate = lineWordGate(opts.markReplayActiveRef.current, opts.busy());
    if (gate === 'ignore') { if (!listenSel.get().open) listenSel.setOpen(false); return; } // replay + Anki clip: no pause, no lookup (and no range left behind)
    if (gate === 'replay') {
      opts.videoRef.current?.pause();
      lookMark.current = opts.onMarkReplayHelped();
      opts.resumeAfter.current = false;
    } else {
      lookMark.current = null;
      pauseForLookup();
    }
    lookLine.current = line;
    if (!fromList) {
      opts.onNoteLooked(line, word);
      setLooked(l => (l.some(x => x.word.toLowerCase() === word.toLowerCase()) ? l : [...l, { word, line }]));
    }
    opts.lookup(word, line.text, aroundOf(opts.lines, opts.lines.indexOf(line)));
  };

  const closeLookup = () => { opts.closeDef(); unpause(); };
  // A drag on the line let go outside it: with the card open only the drag is dropped (the first lookup's pause stays).
  const cancelPress = () => { if (dragCancelResumes(opts.def.word !== null)) unpause(); };

  const makeTutorTarget = (line: Subtitle, word?: string, extra?: string): TutorTarget => {
    const { before, after } = surroundingLines(opts.lines, opts.lines.findIndex(l => l.id === line.id));
    return {
      recordId: opts.record.id, videoName: opts.record.videoFileName, videoPath: opts.record.videoPath,
      title: opts.record.displayName, lang: opts.dictLang, generated: opts.record.generated,
      line, before, after, word, extra,
    };
  };

  const openWatchTutor = () => {
    if (opts.target && !opts.busy()) { pauseForLookup(); opts.setTutorTarget(makeTutorTarget(opts.target)); }
  };
  const openDefTutor = () => {
    const line = lookLine.current ?? opts.target;
    if (!line || !opts.def.word) return;
    const extra = aiNoteOf(opts.def), word = opts.def.word;
    opts.closeDef();
    opts.setTutorTarget(makeTutorTarget(line, word, extra || undefined));
  };
  const closeTutor = () => { opts.setTutorTarget(null); unpause(); };

  const openEditLine = (idx: number) => { if (!opts.busy()) { pauseForLookup(); opts.setEditIndex(idx); } };
  const closeEditLine = () => { opts.setEditIndex(null); unpause(); };
  const onSavedEdit = (res: Extract<ApplyLineEditResult, { ok: true }>) => {
    void patchTransCacheOnTextEdit(opts.record.id, opts.lineTexts, res.lines.map(l => l.text)).catch(() => {});
    opts.onSavedSubEdit(res.subtitleText, res.subsAt);
    opts.setEditIndex(null);
    opts.say('subEdit.saved');
    unpause();
  };

  const keepWord = async (word: string, definition: string, example: string, ai: string) => {
    const l = lookLine.current;
    if (!l) return 'saved' as const;
    const outcome = await saveWordGuarded({
      ref: { videoId: opts.record.id, videoName: opts.record.videoFileName, text: l.text, start: l.startTime, end: l.endTime },
      word, definition, example, ai, generated: opts.record.generated, lang: opts.dictLang,
    }).catch(e => { console.error(e); return 'saved' as const; });
    if (outcome === 'already_exists') opts.sayText(opts.alreadyInDeckMsg);
    return outcome;
  };

  const wordToAnki = async (word: string, definition: string, example?: string) => {
    if (!lookLine.current) return;
    opts.clearLoopGap();
    exposureBreak(opts.videoRef.current);
    opts.wordRecording.current = true;
    try { await opts.handleWordToAnki(word, definition, lookLine.current, example); } finally { opts.wordRecording.current = false; }
  };

  return {
    looked, lookLine, cachedTrans, toggleBilingual,
    pauseForLookup, unpause, cancelPress, onWord, pressReplayWord, closeLookup,
    openWatchTutor, openDefTutor, closeTutor,
    openEditLine, closeEditLine, onSavedEdit, keepWord, wordToAnki,
  };
}
