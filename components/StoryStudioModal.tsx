// AI 素材工坊弹窗（B2.3）：手动触发生成生词短故事 / A-B 双人播客对话，
// 生成前展示预估 token，生成后展示本地覆盖率与双声线试听，入库标 generated: true。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Play, Sparkles, Square, Volume2, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { aiRouter } from '../utils/aiConfig';
import { DECK_LANGS, langName } from '../utils/deckLang';
import type { TtsArticleProgress } from '../utils/desktop';
import type { DictLang } from '../utils/dictionary';
import { getLang, useT } from '../utils/i18n';
import { notifyLibraryChanged } from '../utils/importJob';
import { getAllCards, type ReviewCard } from '../utils/review';
import { loadClip, playClip, releaseClip, stopClip, type Clip } from '../utils/speech';
import {
  estimateStoryTokens,
  generateStoryMaterial,
  pickStudioTargets,
  type StoryGenerateResult,
  type StoryMode,
  type StudioTargetWord,
} from '../utils/storyStudio';
import { getAllVideoRecords } from '../utils/videoStorage';
import { getVocabMap, type VocabEntry } from '../utils/vocabBrain';
import { Btn, Card, Seg, Stamp, inputCls } from './ui';

const STUDIO_LANGS: DictLang[] = DECK_LANGS.filter((l): l is DictLang => l !== 'other');

interface Props {
  initialLang?: DictLang;
  onClose: () => void;
  onOpen?: (record: VideoRecord) => void;
}

const StoryStudioModal: React.FC<Props> = ({ initialLang, onClose, onOpen }) => {
  const t = useT();
  const uiLang = getLang();
  const [lang, setLang] = useState<DictLang>(initialLang && STUDIO_LANGS.includes(initialLang) ? initialLang : 'en');
  const [mode, setMode] = useState<StoryMode>('story');
  const [cards, setCards] = useState<ReviewCard[]>([]);
  const [records, setRecords] = useState<VideoRecord[]>([]);
  const [vocabMap, setVocabMap] = useState<Record<string, VocabEntry>>({});
  const [loading, setLoading] = useState(true);
  const [topic, setTopic] = useState('');
  const [customWords, setCustomWords] = useState('');
  const [busy, setBusy] = useState(false);
  const [ttsProg, setTtsProg] = useState<TtsArticleProgress | null>(null);
  const [err, setErr] = useState('');
  const [result, setResult] = useState<StoryGenerateResult | null>(null);
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const clipRef = useRef<Clip | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const aliveRef = useRef(true);
  const playSeqRef = useRef(0);

  const aiReady = !!aiRouter('story');

  useEffect(() => {
    let live = true;
    setLoading(true);
    Promise.all([
      getAllCards().catch(() => [] as ReviewCard[]),
      getAllVideoRecords().catch(() => [] as VideoRecord[]),
    ]).then(([c, r]) => {
      if (!live) return;
      setCards(c);
      setRecords(r);
      setLoading(false);
    });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    let live = true;
    getVocabMap(lang).then(m => { if (live) setVocabMap(m); }).catch(() => { if (live) setVocabMap({}); });
    return () => { live = false; };
  }, [lang]);

  const picked = useMemo(
    () => pickStudioTargets(lang, cards, vocabMap, records),
    [lang, cards, vocabMap, records],
  );

  useEffect(() => {
    setTopic(prev => (prev ? prev : picked.topic));
  }, [picked.topic]);

  const manualWords = useMemo(
    () => customWords.split(/[,，\n]/).map(s => s.trim()).filter(Boolean).slice(0, 12),
    [customWords],
  );
  const targetList = useMemo(
    () => (manualWords.length > 0 ? manualWords : picked.targets.map(x => x.word)),
    [manualWords, picked.targets],
  );
  const estimate = useMemo(
    () => estimateStoryTokens(lang, targetList, topic, mode),
    [lang, targetList, topic, mode],
  );

  const stopAudio = () => {
    playSeqRef.current++;
    stopClip();
    if (clipRef.current) { releaseClip(clipRef.current); clipRef.current = null; }
    if (aliveRef.current) setPlayingIdx(null);
  };

  useEffect(() => {
    aliveRef.current = true;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onCloseRef.current(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      aliveRef.current = false;
      window.removeEventListener('keydown', onKey, true);
      abortRef.current?.abort();
      stopAudio();
    };
  }, []);

  const runGenerate = async () => {
    if (busy || !aiReady || targetList.length === 0) return;
    stopAudio();
    setBusy(true);
    setErr('');
    setResult(null);
    setTtsProg(null);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await generateStoryMaterial({
        lang,
        targets: targetList,
        topic,
        mode,
        signal: ac.signal,
        onTtsProgress: p => { if (aliveRef.current) setTtsProg(p); },
      });
      if (!aliveRef.current || ac.signal.aborted) return;
      setResult(res);
      notifyLibraryChanged();
    } catch (e) {
      if (aliveRef.current && !ac.signal.aborted) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (aliveRef.current) { setBusy(false); setTtsProg(null); }
    }
  };

  const playTurn = async (idx: number, text: string, voice: string) => {
    if (playingIdx === idx) { stopAudio(); return; }
    stopAudio();
    const seq = playSeqRef.current;
    setPlayingIdx(idx);
    try {
      const clip = await loadClip(text, lang, voice);
      if (!aliveRef.current || playSeqRef.current !== seq) { releaseClip(clip); return; }
      clipRef.current = clip;
      playClip(clip, () => {
        if (aliveRef.current && playSeqRef.current === seq) setPlayingIdx(null);
      });
    } catch {
      if (aliveRef.current && playSeqRef.current === seq) setPlayingIdx(null);
    }
  };

  const reasonLabel = (r: StudioTargetWord['reason']) =>
    t(r === 'blindspot' ? 'story.tagBlindspot' : r === 'due' ? 'story.tagDue' : 'story.tagHard');

  const node = (
    <div className="fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card
        className="w-full max-w-xl max-h-[88vh] flex flex-col shadow-lift"
        role="dialog"
        aria-modal="true"
        aria-label={t('story.title')}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-6 pt-6 pb-3 flex items-start justify-between gap-3 border-b border-line">
          <div>
            <h3 className="text-xl font-semibold leading-tight flex items-center gap-2">
              <Sparkles size={18} className="text-accent" /> {t('story.title')}
            </h3>
            <p className="mt-1 text-xs text-mute leading-relaxed">{t('story.sub')}</p>
          </div>
          <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')}><X size={16} /></Btn>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 flex flex-col gap-4">
          {!result ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <Seg<DictLang>
                  size="sm"
                  value={lang}
                  onChange={l => { setLang(l); setTopic(''); setErr(''); }}
                  options={STUDIO_LANGS.map(l => ({ value: l, label: langName(l, uiLang, l) }))}
                />
                <Seg<StoryMode>
                  size="sm"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'story', label: t('story.modeStory') },
                    { value: 'dialogue', label: t('story.modeDialogue') },
                  ]}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-mute">{t('story.topicLabel')}</span>
                <input
                  value={topic}
                  onChange={e => setTopic(e.target.value)}
                  placeholder={t('story.topicPlaceholder')}
                  className={inputCls}
                />
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-mute">
                    {t('story.targetsLabel', { n: targetList.length })}
                  </span>
                  <span className="text-xs text-mute tabular-nums">
                    {t('story.estTokens', { n: estimate.totalTokens })}
                  </span>
                </div>
                {loading ? (
                  <p className="text-xs text-mute flex items-center gap-1.5"><Loader2 size={13} className="animate-spin" /> {t('story.loadingWords')}</p>
                ) : picked.targets.length > 0 && manualWords.length === 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {picked.targets.map(item => (
                      <span key={item.lemma} className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-shade text-xs">
                        <span className="font-medium text-ink">{item.word}</span>
                        <span className="text-[11px] text-mute">{reasonLabel(item.reason)}</span>
                      </span>
                    ))}
                  </div>
                ) : picked.targets.length === 0 && manualWords.length === 0 ? (
                  <p className="text-xs text-mute">{t('story.noWordsHint')}</p>
                ) : null}
                <input
                  value={customWords}
                  onChange={e => setCustomWords(e.target.value)}
                  placeholder={t('story.customWordsPlaceholder')}
                  className={inputCls}
                />
              </div>

              <p className="text-xs text-mute leading-relaxed">{t('story.noFsrsHint')}</p>
              {!aiReady && <p className="text-xs text-accent">{t('story.needAi')}</p>}
              {err && <p className="text-xs text-accent" role="alert">{err === 'story:empty' ? t('story.errEmpty') : err}</p>}
              {busy && ttsProg && (
                <p className="text-xs text-mute flex items-center gap-1.5" role="status">
                  <Loader2 size={13} className="animate-spin" /> {t('story.ttsProgress', ttsProg)}
                </p>
              )}
            </>
          ) : (
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-lg font-semibold leading-snug">{result.title}</h4>
                <Stamp tone={result.audioReady ? 'accent-soft' : 'shade'}>
                  {t(result.audioReady ? 'story.audioReady' : 'story.textFallback')}
                </Stamp>
              </div>
              <div className="text-xs text-mute flex flex-wrap items-center gap-2">
                <span>{t('story.coverage', { hit: result.coverage.hit.length, total: result.coverage.targets.length })}</span>
                {result.coverage.missed.length > 0 && (
                  <span>· {t('story.missedWords', { words: result.coverage.missed.join(', ') })}</span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                {result.turns.map((turn, idx) => (
                  <div key={idx} className="px-3 py-2 rounded-xl bg-shade flex items-start gap-2.5">
                    {result.mode === 'dialogue' && (
                      <Stamp tone={turn.speaker === 'A' ? 'accent-soft' : 'shade'} className="mt-0.5 shrink-0">{turn.speaker}</Stamp>
                    )}
                    <p className="flex-1 min-w-0 font-serif text-[15px] leading-relaxed text-ink">{turn.text}</p>
                    <Btn
                      square
                      size="sm"
                      flat
                      onClick={() => { void playTurn(idx, turn.text, turn.voice); }}
                      aria-label={t('story.previewLine')}
                    >
                      {playingIdx === idx ? <Square size={13} /> : <Volume2 size={14} />}
                    </Btn>
                  </div>
                ))}
              </div>
              <p className="text-xs text-mute">{t('story.savedNotice')}</p>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-line flex items-center justify-end gap-2.5">
          {!result ? (
            <>
              {busy ? (
                <Btn onClick={() => abortRef.current?.abort()}>{t('dialog.cancel')}</Btn>
              ) : (
                <Btn flat onClick={onClose}>{t('common.close')}</Btn>
              )}
              <Btn tone="accent" disabled={!aiReady || targetList.length === 0 || busy} onClick={() => { void runGenerate(); }}>
                {busy ? <><Loader2 size={15} className="animate-spin" /> {t('story.generating')}</> : <><Sparkles size={15} /> {t('story.generate')}</>}
              </Btn>
            </>
          ) : (
            <>
              <Btn onClick={() => { stopAudio(); setResult(null); }}>{t('story.makeAnother')}</Btn>
              {onOpen ? (
                <Btn tone="accent" onClick={() => { stopAudio(); onOpen(result.record); }}>
                  <Play size={14} fill="currentColor" /> {t('story.openNow')}
                </Btn>
              ) : (
                <Btn tone="accent" onClick={onClose}>{t('common.close')}</Btn>
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
};

export default StoryStudioModal;
