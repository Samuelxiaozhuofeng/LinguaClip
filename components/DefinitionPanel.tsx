import React, { useEffect, useRef, useState } from 'react';
import { Loader2, X, Check, Plus, Sparkles, BookmarkPlus, BookmarkCheck, Volume2, MessageCircleQuestion } from 'lucide-react';
import * as AI from '../utils/ai';
import { DictEntry, Seg, Sense, senseToAnki } from '../utils/dictionary';
import { Btn, Card, Stamp } from './ui';
import { useT } from '../utils/i18n';
import { escHtml, withAiBlock } from '../utils/anki';
import { useClip } from './ReviewSession';
import { lineSourceFor, type Source } from '../utils/clips';
import { getAllVideoRecords, getVideoRecord } from '../utils/videoStorage';
import { getAllCards } from '../utils/review';
import { hasRealSourceWordCard, type WordSaveOutcome } from '../utils/storyStudio';
import { loadWords } from '../utils/wordTimes';
import { locateWord, type WordSpot } from '../utils/wordAudio';
import { getCrossAppear, getWordVoice } from '../utils/storage';
import { wordVoiceUrl } from '../utils/wordVoice';
import type { DictEntryWithMeta } from '../utils/dictRecommend';
import type { DictLang } from '../utils/dictionary';
import { senseWords } from '../utils/exprWrite/scene';
import { detectLang } from '../utils/langDetect';
import { inferVideoLang, recordVocabKnown, recordVocabLookup } from '../utils/vocabBrain';
import { isWordTtsMode } from '../utils/picture/crossModule';
import { langFromPictureId } from '../utils/picture/ids';
import CrossAppearRow from './CrossAppearRow';
import { useWordMarks, type LineAt } from '../hooks/useWordMarks';
import { phraseHintSeen } from '../hooks/usePhraseDrag';
import { placeBeside } from './cardPlace';

// Single word-definition surface for both learning modes: a small card beside the
// clicked word (below it, or above when there's more room there), closed by Esc, the X or a click outside. A dictionary entry is
// listed meaning by meaning; each has its own "+" that sends just that meaning
// (and its first two examples) to Anki as an audio card. The AI can point at the
// meaning this sentence uses (pick); an AI-only answer (data) gets one "+".
// Next to each "+", a bookmark keeps the same meaning in the word review deck.

// The line the word was looked up in, for its little speaker (docs/word-audio.md). `source`
// unset = the record's video; `busy` = the page is recording an Anki clip, so no sound now.
export type SayLine = { videoId: string; text: string; start: number; end: number; source?: Source | null; busy?: boolean };

// strip: a row drawn with the card's own player; backdrop: style for the click-away layer (a hole over the line, so its words stay clickable).
// busy: this card's own word clip is being cut for Anki (the strip goes quiet).
// foot: the bottom row on the same player (把这段加入听辨复习 and the line's saved parts, components/ListenFocusRow.tsx).
export type ListenSlot = { strip: (clip: ReturnType<typeof useClip>, busy: boolean) => React.ReactNode; foot?: (clip: ReturnType<typeof useClip>, busy: boolean) => React.ReactNode; backdrop?: React.CSSProperties };
export type WordToAnki = (word: string, definition: string, example?: string) => void | Promise<void>;

export interface DefinitionState {
  word: string | null;
  anchor?: DOMRect; // the clicked word, where the card opens
  dict: DictEntry[] | null;
  context?: string; // the line the word was clicked in, for the AI pick
  around?: string; // the lines before and after it, for the cultural meaning
  data: AI.WordDefinition | null;
  loading: boolean;
  aiLoading?: boolean;
  aiError?: string;
  pick?: AI.SensePick; // index counts every meaning across the entries, from 1
  failed: boolean;
  error?: string;
}

export const emptyDefinition: DefinitionState = { word: null, dict: null, data: null, loading: false, failed: false };

// AI text is plain text: escaped before it becomes card HTML.
const aiHtml = (d: AI.WordDefinition) => `<b>${escHtml(d.word)}</b> <i>(${escHtml(d.partOfSpeech)})</i><br/>${escHtml(d.definition)}`;

// The AI's word on this line (what it means here, the cultural meaning), kept apart from the
// dictionary's: its own field on a word card, its own block after the meaning on an Anki card.
export const aiNoteOf = (def: DefinitionState): string =>
  (def.dict ? [def.pick?.note, def.pick?.culture] : [def.data?.culture]).filter(Boolean).join('\n');

// What a word card gets when kept without opening the card (the reader's summary): the
// first sense of the entry spelled `prefer` (else the first entry), else the AI's answer.
export const keepFields = (def: DefinitionState, prefer: string | null): { definition: string; example: string; ai: string } | null => {
  const entry = def.dict?.find(e => e.word === prefer) ?? def.dict?.[0];
  if (entry?.senses[0]) return { ...senseToAnki(entry, entry.senses[0]), ai: aiNoteOf(def) };
  return def.data ? { definition: aiHtml(def.data), example: '', ai: aiNoteOf(def) } : null;
};

// The AI's cultural meaning, at the top of the card (plain text, never HTML).
const CultureNote: React.FC<{ text: string }> = ({ text }) => {
  const t = useT();
  return (
    <div className="rounded-lg bg-accent-soft px-3 py-2 text-sm leading-relaxed whitespace-pre-line">
      <div className="text-xs text-accent font-medium mb-0.5 flex items-center gap-1"><Sparkles size={12} /> {t('definition.culture')}</div>
      {text}
    </div>
  );
};

const SegText: React.FC<{ line: Seg[] }> = ({ line }) => (
  <>
    {line.map((p, k) => (typeof p === 'string'
      ? <React.Fragment key={k}>{p}</React.Fragment>
      : 'ruby' in p ? <ruby key={k}>{p.ruby}<rt>{p.rt}</rt></ruby>
      : <img key={k} src={p.img} alt="" className="inline h-[1em] align-[-0.12em] mix-blend-multiply dark:invert dark:hue-rotate-180 dark:mix-blend-screen" />))}
  </>
);

// One "+" per meaning. One Anki card per word on a line: once any meaning went, every "+"
// shows it, reopened or not (useWordMarks); while one is recording the audio clip, the others wait.
type AddState = { busy: string | null; failed: string | null };

const AddBtn: React.FC<{ id: string; add: AddState; sent: boolean; onAdd: (id: string) => void }> = ({ id, add, sent, onAdd }) => {
  const t = useT();
  const busy = add.busy === id;
  const failed = add.failed === id;
  return (
    <Btn
      square size="sm" tone={sent ? 'accent-soft' : 'white'}
      disabled={sent || add.busy !== null}
      onClick={() => onAdd(id)}
      title={sent ? t('common.added') : failed ? t('common.failed') : t('definition.addSense')}
      aria-label={t('definition.addSense')}
      className="shrink-0"
    >
      {busy ? <Loader2 size={14} className="animate-spin" /> : sent ? <Check size={14} /> : failed ? <X size={14} /> : <Plus size={14} />}
    </Btn>
  );
};

const SenseRow: React.FC<{ sense: Sense; picked: boolean; note?: string; culture?: string; action: React.ReactNode }> = ({ sense, picked, note, culture, action }) => {
  const t = useT();
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => { if (picked) ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, [picked]);
  return (
    <li ref={ref} className={`flex gap-3 items-start rounded-lg -mx-2 px-2 py-1.5 ${picked ? 'bg-accent-soft ring-1 ring-accent/60' : ''}`}>
      <div className="flex-1 min-w-0 text-sm leading-relaxed whitespace-pre-line">
        {sense.pos && <span className="text-mute italic mr-2">{sense.pos}</span>}
        {sense.phrase && <span className="font-medium mr-2">{sense.phrase}</span>}
        <SegText line={sense.text} />
        {sense.examples[0] && <div className="mt-0.5 text-[13px] text-mute"><SegText line={sense.examples[0]} /></div>}
        {picked && note && <div className="mt-1.5 text-sm text-accent">{t('ai.notePrefix')}{note}</div>}
        {picked && culture && <div className="mt-2"><CultureNote text={culture} /></div>}
      </div>
      {action}
    </li>
  );
};

const DefinitionPanel: React.FC<{
  def: DefinitionState;
  onClose: () => void;
  onWordToAnki?: WordToAnki;
  onExplain?: () => void;
  onKeepWord?: (word: string, definition: string, example: string, ai: string) => void | WordSaveOutcome | Promise<void | WordSaveOutcome>;
  onAskTutor?: () => void;
  say?: SayLine | null;
  at?: LineAt | null; // the line a kept word is filed under, when there is no `say` to tell it
  phraseTip?: boolean; // the line looked up from can be dragged across for a phrase
  footer?: React.ReactNode; // the reader's line actions (save / replay / more), a row under the meanings
  listen?: ListenSlot; // the watch page's listen strip (components/ListenStrip.tsx), on this card's own player
  express?: (w: { base: string; text: string; meaning: string }) => React.ReactNode; // the reader's 「我想表达」(docs/expr-write.md): with it, a row 加入复习 | 我想表达
}> = ({ def, onClose, onWordToAnki, onExplain, onKeepWord, onAskTutor, say, at, phraseTip = true, footer, listen, express }) => {
  const t = useT();
  const [add, setAdd] = useState<AddState>({ busy: null, failed: null });
  const marks = useWordMarks(at !== undefined ? at : say ? { videoId: say.videoId, start: say.start } : null, def.word);
  const [alreadyHint, setAlreadyHint] = useState(false);

  // Its own little player: the page's video keeps its place and its pause. Gone with the popup.
  const clip = useClip();
  const [spot, setSpot] = useState<{ src: Source | null; at: WordSpot | null } | null>(null); // null = still finding it
  const [wordLang, setWordLang] = useState<DictLang | null>(null);
  const [isGenerated, setIsGenerated] = useState(false);
  const lookedRecordedRef = useRef<string>('');
  useEffect(() => {
    if (!def.word) { setWordLang(null); setIsGenerated(false); return; }
    let live = true;
    const resolveRec = say?.videoId
      ? getVideoRecord(say.videoId).catch(() => null)
      : Promise.resolve(null);
    resolveRec.then(rec => {
      if (!live) return;
      setIsGenerated(rec?.generated === true);
      const finalLang = (rec ? inferVideoLang(rec) : null) ?? langFromPictureId(say?.videoId) ?? detectLang([def.context || '', def.word || '']);
      setWordLang(finalLang);
      const sig = `${finalLang ?? ''}\0${def.word}`;
      if (finalLang && def.word && !/\s/.test(def.word.trim()) && !def.loading && lookedRecordedRef.current !== sig) {
        lookedRecordedRef.current = sig;
        void recordVocabLookup(finalLang, def.word).catch(console.error);
      }
    });
    return () => { live = false; };
  }, [def.word, def.context, def.loading, say?.videoId]);
  useEffect(() => {
    if (!say || !def.word) return;
    let live = true;
    // Original gone and this line kept: its saved sound, not the silent missing file (lineSourceFor).
    const src = say.source !== undefined ? Promise.resolve(say.source) : lineSourceFor(say.videoId, say.text, say.start, say.end);
    Promise.all([src, loadWords(say.videoId)]).then(([s, words]) => {
      if (live) setSpot({ src: s, at: locateWord({ text: say.text, startTime: say.start, endTime: say.end }, def.word!, words) });
    });
    return () => { live = false; };
  }, [say?.videoId, say?.text, say?.start, say?.end, say?.source]); // eslint-disable-line react-hooks/exhaustive-deps
  const tts = isWordTtsMode(say?.videoId, getWordVoice());
  const hasClip = !!spot?.src && !!spot.at;
  const canSay = (tts || hasClip) && !say?.busy && add.busy === null;
  const spotNow = useRef(spot); // the fallback plays where the word is by then, not at the click
  spotNow.current = spot;
  const sayWord = () => {
    if (!canSay || !say) return;
    const url = tts && def.word ? wordVoiceUrl(def.word, say.videoId) : Promise.resolve(null);
    clip.playVoice(url, () => {
      const s = spotNow.current;
      if (s?.src && s.at) clip.play(s.src, s.at.from, s.at.to);
      else if (tts && def.word) clip.speakText(def.word, wordLang ?? langFromPictureId(say?.videoId));
    });
  };
  const sayBtn = say && (
    <Btn square size="sm" flat disabled={!canSay} onClick={() => { sayWord(); }}
      title={spot && !spot.at && !tts ? t('definition.sayNone') : t(tts ? 'definition.sayWord' : 'definition.say')} aria-label={t(tts ? 'definition.sayWord' : 'definition.say')} className="shrink-0 self-center">
      <Volume2 size={15} />
    </Btn>
  );

  // id = "entry:sense" or "ai"; the popup is remounted per word, so ids never clash.
  const fieldsOf = (id: string): { definition: string; example?: string } | null => {
    if (id === 'ai') return def.data ? { definition: aiHtml(def.data) } : null;
    const [e, s] = id.split(':').map(Number);
    const entry = def.dict?.[e];
    return entry?.senses[s] ? senseToAnki(entry, entry.senses[s]) : null;
  };

  // A line keeps one card per word: keeping another meaning swaps it in, and the ✓ moves with it.
  const isKept = (id: string) => marks.keptDef !== null && fieldsOf(id)?.definition === marks.keptDef;
  const ids = def.dict ? def.dict.flatMap((e, ei) => e.senses.map((_, si) => `${ei}:${si}`)) : def.data ? ['ai'] : [];
  const keptOther = !!onKeepWord && !def.loading && marks.keptDef !== null && ids.length > 0 && !ids.some(isKept);

  const keep = async (id: string) => {
    const fields = fieldsOf(id);
    if (!onKeepWord || !def.word || !fields) return;
    const before = marks.keptDef; // put back when nothing gets written
    marks.markKept(fields.definition);
    if (isGenerated) {
      const [cards, records] = await Promise.all([
        getAllCards().catch(() => []),
        getAllVideoRecords().catch(() => []),
      ]);
      const genIds = new Set<string>(say?.videoId ? [say.videoId] : []);
      for (const r of records) if (r.generated) genIds.add(r.id);
      if (hasRealSourceWordCard(cards, def.word, wordLang, genIds)) {
        marks.markKept(before);
        setAlreadyHint(true);
        return;
      }
    }
    const outcome = await Promise.resolve(onKeepWord(def.word, fields.definition, fields.example ?? '', aiNoteOf(def)));
    if (outcome === 'already_exists') { marks.markKept(before); setAlreadyHint(true); } else marks.afterKept();
  };

  const send = async (id: string) => {
    if (!onWordToAnki || !def.word) return;
    const fields = fieldsOf(id);
    if (!fields) return;
    setAdd(a => ({ ...a, busy: id, failed: null }));
    marks.startSend();
    try {
      await onWordToAnki(def.word, withAiBlock(fields.definition, aiNoteOf(def)), fields.example);
      marks.markSent();
      setAdd({ busy: null, failed: null });
      const lang = wordLang ?? detectLang([def.context || '', def.word]);
      if (lang && !/\s/.test(def.word.trim())) void recordVocabKnown(lang, def.word).catch(console.error);
    } catch {
      marks.failSend();
      setAdd({ busy: null, failed: id });
    }
  };
  const action = (id: string) => (
    <div className="shrink-0 flex gap-1.5">
      {onKeepWord && (
        <Btn
          square size="sm" tone={isKept(id) ? 'accent-soft' : 'white'}
          disabled={isKept(id)}
          onClick={() => keep(id)}
          title={isKept(id) ? t('definition.kept') : t('definition.keep')}
          aria-label={t('definition.keep')}
        >
          {isKept(id) ? <BookmarkCheck size={14} /> : <BookmarkPlus size={14} />}
        </Btn>
      )}
      {onWordToAnki && <AddBtn id={id} add={add} sent={marks.ankiSent} onAdd={send} />}
    </div>
  );

  let n = 0; // running meaning number, matching pick.index
  const pickIndex = def.pick?.index ?? null;
  // The row's two actions work on one meaning: the one the AI picked, else the first.
  const prefId = pickIndex !== null && pickIndex > 0 && ids[pickIndex - 1] ? ids[pickIndex - 1] : ids[0];
  const wantOf = (id: string) => {
    if (id === 'ai') return def.data ? { base: def.data.word || def.word || '', text: def.word || '', meaning: def.data.definition } : null;
    const [ei, si] = id.split(':').map(Number), e = def.dict?.[ei], sense = e?.senses[si];
    // the meaning only: never the headword / part of speech that the Anki fields lead with
    return sense ? { base: e?.word || def.word || '', text: def.word || '', meaning: senseWords(sense.text) } : null;
  };
  const want = express && !def.loading && prefId ? wantOf(prefId) : null;

  return (
  <div className="fixed inset-0 z-40 fade-in" style={listen?.backdrop} onMouseDown={onClose}>
  {(say || listen) && clip.video('hidden')}
  <Card className="absolute !rounded-2xl shadow-lift flex flex-col" style={placeBeside(def.anchor)} role="dialog" aria-label={t('definition.ariaLabel')} onMouseDown={e => e.stopPropagation()}>
    <Btn square size="sm" flat onClick={onClose} title={t('common.close')} className="!absolute right-2 top-2 z-10"><X size={15} /></Btn>
    {listen && <div data-def-listen className="shrink-0 border-b border-line pl-3 pr-11 py-2">{listen.strip(clip, !!say?.busy || add.busy !== null)}</div>}

    <div className="flex-1 overflow-y-auto p-4 pr-10">
      {def.loading ? (
        <div className="flex items-center gap-3 text-sm text-mute"><Loader2 size={18} className="animate-spin" /> {t('definition.asking')}</div>
      ) : def.dict ? (
        <div className="space-y-4">
          {onExplain && !def.pick && (
            def.aiLoading ? (
              <div className="flex items-center gap-3 text-sm text-mute"><Loader2 size={18} className="animate-spin" /> {t('definition.explaining')}</div>
            ) : (
              <div className="space-y-2">
                <Btn tone="white" size="sm" onClick={onExplain} className="w-full"><Sparkles size={14} /> {t('definition.explain')}</Btn>
                {def.aiError && <div className="text-sm text-mute leading-relaxed whitespace-pre-wrap break-words">{def.aiError}</div>}
              </div>
            )
          )}
          {def.pick && pickIndex === null && (
            <p className="text-sm text-accent">{t('definition.noPick')}{def.pick.note && ` ${def.pick.note}`}</p>
          )}
          {def.pick?.culture && pickIndex === null && <CultureNote text={def.pick.culture} />}
          {def.dict.map((e, ei) => {
            const meta = (e as DictEntryWithMeta).meta;
            return (
              <div key={ei} className="space-y-3">
                <div className="flex items-baseline gap-2.5 flex-wrap">
                  <h4 className="font-serif text-2xl leading-none break-words">{e.word}</h4>
                  {ei === 0 && sayBtn}
                  {e.phonetic && <span className="text-sm text-mute font-mono">{e.phonetic}</span>}
                  {meta?.pitch?.slice(0, 2).map((p, pi) => (
                    <Stamp key={`p-${pi}`} tone="shade">[{p.positions.join(',')}]</Stamp>
                  ))}
                  {meta?.freq?.slice(0, 2).map((f, fi) => (
                    <Stamp key={`f-${fi}`} tone="shade">{f.dict} {f.label}</Stamp>
                  ))}
                  {/* Local dictionaries each name themselves (their licences ask for credit). */}
                  {(ei === 0 || e.dictName !== def.dict![ei - 1].dictName) && <Stamp tone="shade">{e.dictName ?? t(`dict.${e.source}`)}</Stamp>}
                </div>
                {e.note && <p className="text-xs text-mute">{e.note}</p>}
                <ul className="space-y-1">
                  {e.senses.map((s, si) => {
                    const picked = ++n === pickIndex;
                    return <SenseRow key={si} sense={s} picked={picked} note={def.pick?.note} culture={def.pick?.culture} action={action(`${ei}:${si}`)} />;
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      ) : def.data ? (
        <div className="flex gap-3 items-start">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2"><h4 className="font-serif text-2xl leading-none break-words">{def.data.word}</h4>{sayBtn}</div>
            <Stamp tone="shade" className="mt-2">{def.data.partOfSpeech}</Stamp>
            <p className="text-sm leading-relaxed mt-2">{def.data.definition}</p>
            {def.data.culture && <div className="mt-3"><CultureNote text={def.data.culture} /></div>}
          </div>
          {action('ai')}
        </div>
      ) : def.failed ? (
        <div className="space-y-3">
          <h4 className="font-serif text-2xl leading-none break-words">{def.word}</h4>
          <div className="text-sm text-mute leading-relaxed whitespace-pre-wrap break-words">{def.error}</div>
        </div>
      ) : (
        <p className="text-sm text-mute">{t('definition.emptyHint')}</p>
      )}
      {alreadyHint && (
        <p className="mt-2.5 text-xs text-mute" role="status">{t('story.alreadyInDeck')}</p>
      )}
      {keptOther && !alreadyHint && <p className="mt-2.5 text-xs text-mute">{t('definition.keptOther')}</p>}
      {phraseTip && !def.loading && def.word && !/\s/.test(def.word.trim()) && !phraseHintSeen() && (
        <p className="mt-2.5 text-xs text-mute">{t('definition.phraseTip')}</p>
      )}
      {!def.loading && def.word && getCrossAppear() && (
        <CrossAppearRow word={def.word} lang={wordLang} excludeVideoId={say?.videoId} fallbackText={def.context || def.word} compact />
      )}
    </div>
    {want && (
      <div data-def-acts className="shrink-0 border-t border-line px-3 py-2 flex flex-wrap items-center gap-2">
        {onKeepWord && (
          <Btn size="sm" tone={isKept(prefId) ? 'accent-soft' : 'white'} disabled={isKept(prefId)} onClick={() => keep(prefId)}>
            {isKept(prefId) ? <BookmarkCheck size={14} /> : <BookmarkPlus size={14} />} {t(isKept(prefId) ? 'ew.inReview' : 'ew.addReview')}
          </Btn>
        )}
        {express!(want)}
      </div>
    )}
    {onAskTutor && !def.loading && def.word && (
      <div className="shrink-0 border-t border-line px-4 py-2 flex justify-end">
        <Btn size="sm" flat onClick={onAskTutor} title={t('tutor.askTitle')}>
          <MessageCircleQuestion size={14} /> {t('tutor.askBtn')}
        </Btn>
      </div>
    )}
    {footer && <div data-def-footer className="shrink-0 border-t border-line px-2.5 py-2">{footer}</div>}
    {listen?.foot && <div data-def-focus className="shrink-0 border-t border-line px-3 py-2.5">{listen.foot(clip, !!say?.busy || add.busy !== null)}</div>}
  </Card>
  </div>
  );
};

export default DefinitionPanel;
