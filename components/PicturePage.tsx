// 看图学词全屏练习页外壳（探索 / 听音点图 / 看图打词 / 改框 / 查词弹窗 / 发音），遵循 docs/picture.md §1。
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { PictureItem, VideoRecord } from '../types';
import { useLookup } from '../hooks/useLookup';
import { usePictureBoxEdit } from '../hooks/usePictureBoxEdit';
import { usePictureDismiss } from '../hooks/usePictureDismiss';
import { usePictureSession } from '../hooks/usePictureSession';
import { isSameLookupWord, keepPictureLookupWord } from '../hooks/useWordMarks';
import { langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { pickPicturePath, pictureFile, pictureImportPath, videoSrcFromPath } from '../utils/desktop';
import { useLang, useT } from '../utils/i18n';
import { addPictureCard, cardForSlot, countPictureReviewSlots } from '../utils/picture/cards';
import { usesArticle } from '../utils/picture/article';
import { isVisionReady } from '../utils/picture/config';
import { formatPictureError } from '../utils/picture/errors';
import {
  clearDetectNotice,
  getDetectNotice,
  getPictureJobsVersion,
  cancelDetectJob,
  isDetectingPicture,
  isFillingSlot,
  isQueuedDetect,
  runDetectJob,
  runFillBlankMeaningsJob,
  runFillSingleBoxJob,
  subscribePictureJobs,
} from '../utils/picture/jobs';
import { backfillPackItems } from '../utils/picture/packs';
import { editPicture, getPictureRecord, markPictureSlotDone } from '../utils/picture/store';
import { IS_WINDOWS } from '../utils/platform';
import { getAllCards, subscribeCards, type ReviewCard } from '../utils/review';
import { usePracticeClock } from '../utils/today';
import DefinitionPanel from './DefinitionPanel';
import PictureBackToVideo from './PictureBackToVideo';
import PictureCard from './PictureCard';
import PictureStage, { type PicturePracticeMode } from './PictureStage';
import UndoToast from './UndoToast';
import { Btn, Seg, useToast } from './ui';

interface PicturePageProps {
  record: VideoRecord;
  onExit: () => void;
  onJumpToVideo?: (record: VideoRecord, sec: number) => void;
  onOpenPictureSettings?: () => void;
}

const PicturePage: React.FC<PicturePageProps> = ({ record: initialRecord, onExit, onJumpToVideo, onOpenPictureSettings }) => {
  const t = useT();
  const uiLang = useLang();
  usePracticeClock('review', initialRecord.lang ?? initialRecord.id.match(/^img-([a-z]{2,})-/)?.[1] ?? 'en');

  const [record, setRecord] = useState<VideoRecord>(initialRecord);
  const [cards, setCards] = useState<ReviewCard[]>([]);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const addingSlots = useRef(new Set<number>());
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [imageMissing, setImageMissing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState<number | null>(null);
  const [lookupSlot, setLookupSlot] = useState<number>(0);
  const [lookupCtx, setLookupCtx] = useState<string>('');

  const toast = useToast();
  const sayToast = toast.say;
  const jobsVer = useSyncExternalStore(subscribePictureJobs, getPictureJobsVersion);

  const pic = record.picture;
  const lang: DictLang = record.lang ?? 'en';
  const activeItems = useMemo(() => (pic?.items ?? []).filter(it => !it.gone), [pic?.items]);
  const goneItems = useMemo(() => (pic?.items ?? []).filter(it => !!it.gone), [pic?.items]);

  const { def, lookup, explain, closeDef } = useLookup(lang, lookupCtx);

  const addCard = useCallback((item: PictureItem) => {
    addingSlots.current.add(item.slot); // guards 「不再显示」 until the card lands
    return addPictureCard({ id: record.id, name: record.displayName, lang }, item)
      .finally(() => { addingSlots.current.delete(item.slot); });
  }, [record.id, record.displayName, lang]);

  const handleAddReview = useCallback((item: PictureItem) => { void addCard(item); }, [addCard]);

  const handleBatchAddReview = useCallback(async (list: readonly PictureItem[]) => {
    for (const item of list) await addCard(item);
  }, [addCard]);

  const handleSlotCorrect = useCallback((slot: number) => {
    void markPictureSlotDone(record.id, slot).then(updated => {
      if (!updated) return;
      setRecord(prev => {
        if (prev.id !== updated.id) return updated;
        const prevRev = prev.picture?.rev ?? -1;
        const nextRev = updated.picture?.rev ?? -1;
        if (nextRev >= prevRev) return updated;
        if (!prev.picture) return prev;
        const doneSlots = [...new Set([...(prev.picture.doneSlots ?? []), ...(updated.picture?.doneSlots ?? [])])]
          .sort((a, b) => a - b);
        return { ...prev, picture: { ...prev.picture, doneSlots } };
      });
    }).catch(() => {});
  }, [record.id]);

  const dismissRef = useRef<(item: PictureItem) => void>(() => {});
  const editDeleteRef = useRef<(slot: number) => void>(() => {});
  const editUndoRef = useRef<() => boolean>(() => false);
  const session = usePictureSession({
    recordId: record.id,
    lang,
    activeItems,
    editing,
    drawing,
    defOpen: !!def.word,
    selectedSlot,
    setSelectedSlot,
    setEditing,
    setDrawing,
    closeDef,
    onExit,
    onAddReview: handleAddReview,
    onDismiss: (item) => dismissRef.current(item),
    onCorrect: handleSlotCorrect,
    onEditDelete: (slot) => editDeleteRef.current(slot),
    onEditUndo: () => editUndoRef.current(),
    onQuizEmpty: () => sayToast(t('picture.quizNeedWords')),
  });

  // Reload record on job updates + surface stale notice once.
  useEffect(() => {
    let live = true;
    getPictureRecord(record.id).then(fresh => {
      if (live && fresh) setRecord(fresh);
    }).catch(() => {});
    const notice = getDetectNotice(record.id);
    if (notice) {
      sayToast(notice);
      clearDetectNotice(record.id);
    }
    return () => { live = false; };
  }, [record.id, jobsVer, sayToast]);

  // Subscribe to review card changes for live "in review" count and badges.
  useEffect(() => {
    let live = true;
    const load = () => {
      getAllCards()
        .then(all => {
          if (!live) return;
          setCards(all.filter(c => c.deck === 'word' && c.videoId === record.id));
          setCardsLoaded(true);
        })
        .catch(() => {});
    };
    load();
    return subscribeCards(load);
  }, [record.id]);

  // Resolve image file path to <img src>.
  const imageName = pic?.image;
  useEffect(() => {
    let live = true;
    setImageMissing(false);
    setImgSrc(null);
    if (!imageName) {
      setImageMissing(true);
      return;
    }
    pictureFile(imageName).then(path => {
      if (!live) return;
      if (!path) setImageMissing(true);
      else setImgSrc(videoSrcFromPath(path));
    }).catch(() => {
      if (live) setImageMissing(true);
    });
    return () => { live = false; };
  }, [imageName]);

  // Non-Chinese UI on built-in non-English packs: backfill blank meanings locally from bundled English lemmas first.
  const enBackfillStarted = useRef('');
  const [enBackfillReadyFor, setEnBackfillReadyFor] = useState('');
  const needsLocalEnBackfill = !!pic?.pack && (
    (uiLang !== 'zh' && lang !== 'en' && activeItems.some(it => !it.meaning.trim()))
    || (usesArticle(lang) && activeItems.some(it => it.article === undefined))
  );
  useEffect(() => {
    if (!needsLocalEnBackfill || enBackfillStarted.current === record.id) return;
    enBackfillStarted.current = record.id;
    let live = true;
    void backfillPackItems(record, uiLang).then(updated => {
      if (!live) return;
      if (updated) {
        setRecord(prev => {
          if (prev.id !== updated.id) return updated;
          const prevRev = prev.picture?.rev ?? -1;
          const nextRev = updated.picture?.rev ?? -1;
          return nextRev >= prevRev ? updated : prev;
        });
      }
      setEnBackfillReadyFor(record.id);
    }).catch(() => { if (live) setEnBackfillReadyFor(record.id); });
    return () => { live = false; };
  }, [needsLocalEnBackfill, record, uiLang]);

  // English UI on built-in packs: silently fill blank English meanings in background if AI is configured.
  const autoFillStarted = useRef('');
  useEffect(() => {
    if (uiLang !== 'en' || !pic?.pack || !isVisionReady()) return;
    if (needsLocalEnBackfill && enBackfillReadyFor !== record.id) return;
    if (autoFillStarted.current === record.id) return;
    if (!activeItems.some(it => !it.meaning.trim() || (lang !== 'en' && !!it.sentence?.trim() && !it.sentenceMeaning?.trim()))) return;
    autoFillStarted.current = record.id;
    void runFillBlankMeaningsJob(record.id, { uiLang: 'en' });
  }, [uiLang, pic?.pack, record.id, lang, activeItems, needsLocalEnBackfill, enBackfillReadyFor]);

  const hasCard = useCallback((slot: number) => !!cardForSlot(cards, record.id, slot), [cards, record.id]);
  const reviewCount = useMemo(() => countPictureReviewSlots(cards, record.id), [cards, record.id]);

  const applyEdit = useCallback(async (fn: (cur: NonNullable<VideoRecord['picture']>) => NonNullable<VideoRecord['picture']>) => {
    const updated = await editPicture(record.id, fn);
    if (updated) {
      setRecord(prev => {
        if (prev.id !== updated.id) return updated;
        const prevRev = prev.picture?.rev ?? -1;
        const nextRev = updated.picture?.rev ?? -1;
        return nextRev >= prevRev ? updated : prev;
      });
    }
  }, [record.id]);

  const isProtected = useCallback(
    (slot: number) => !cardsLoaded || hasCard(slot) || addingSlots.current.has(slot),
    [cardsLoaded, hasCard],
  );
  const dismiss = usePictureDismiss({
    lang, activeItems, isProtected, hasAnyCard: reviewCount > 0, editing,
    applyEdit, selectedSlot, setSelectedSlot, sayWord: session.sayWord, sayToast,
  });
  dismissRef.current = dismiss.dismissOne;

  const {
    deletedUndoStack, clearDeletedUndo, handleMoveBox, handleDeleteBox, handleUndoDelete, handleAddBox, handleEditItem, handleRemoveGone,
  } = usePictureBoxEdit({ lang, applyEdit, selectedSlot, setSelectedSlot, setDrawing });
  editDeleteRef.current = handleDeleteBox;
  editUndoRef.current = handleUndoDelete;

  const handleFillBoxAi = useCallback(async (slot: number) => {
    const res = await runFillSingleBoxJob(record.id, slot, { uiLang });
    if (res.error) sayToast(formatPictureError(res.error, t));
  }, [record.id, uiLang, sayToast, t]);

  const handleRepickImage = useCallback(async () => {
    const picked = await pickPicturePath();
    if (!picked) return;
    try {
      const imported = await pictureImportPath(picked);
      await applyEdit(cur => ({ ...cur, image: imported.name }));
    } catch (err) {
      sayToast(formatPictureError(err instanceof Error ? err.message : String(err), t));
    }
  }, [applyEdit, sayToast, t]);

  const handleRetryDetect = useCallback(() => {
    if (!isVisionReady()) {
      sayToast(t('picture.needVision'));
      onOpenPictureSettings?.();
      return;
    }
    void runDetectJob(record.id, { uiLang });
  }, [record.id, uiLang, sayToast, t, onOpenPictureSettings]);

  const openLookup = useCallback((item: PictureItem) => {
    setLookupSlot(item.slot);
    setLookupCtx(item.sentence?.trim() || item.word);
    void lookup(item.word, item.sentence?.trim() || item.word);
  }, [lookup]);

  const lookupItem = useMemo(() => activeItems.find(it => it.slot === lookupSlot) ?? null, [activeItems, lookupSlot]);

  const handleKeepFromLookup = useCallback(async (word: string, definition: string, example: string, ai: string) => {
    if (!lookupItem) return;
    const sameAsSlot = isSameLookupWord(word, lookupItem.word, lang);
    return keepPictureLookupWord({
      videoId: record.id,
      videoName: record.displayName,
      slot: lookupItem.slot,
      slotWord: lookupItem.word,
      word: sameAsSlot ? (lookupItem.word || word) : word,
      article: sameAsSlot ? lookupItem.article : undefined,
      definition,
      fallbackMeaning: sameAsSlot ? lookupItem.meaning : '',
      fallbackPhonetic: sameAsSlot ? lookupItem.phonetic : undefined,
      example: example.trim() || (sameAsSlot ? lookupItem.sentenceMeaning : '') || '',
      sentence: (sameAsSlot ? lookupItem.sentence?.trim() : '') || word,
      ai,
      lang,
    });
  }, [lookupItem, record.id, record.displayName, lang]);

  const queued = isQueuedDetect(record.id);
  const running = !queued && isDetectingPicture(record.id);
  const detecting = running || queued;
  // Hand-drawn boxes would be overwritten when the queued detect finally runs: take this picture out of the queue.
  const dequeueBeforeEdit = () => { if (queued) cancelDetectJob(record.id); };
  const canAiFill = isVisionReady();
  const fillingSlot = session.selectedItem ? isFillingSlot(record.id, session.selectedItem.slot) : false;

  return (
    <div className="relative h-full flex flex-col bg-paper text-ink">
      {toast.view}
      <header
        className={`shrink-0 h-14 ${IS_WINDOWS ? 'pl-5' : 'pl-24'} pr-5 border-b border-line bg-page flex items-center justify-between gap-3`}
        data-tauri-drag-region="deep"
      >
        <div className="flex items-center gap-3 min-w-0">
          <Btn size="sm" flat onClick={onExit} aria-label={t('picture.back')}>
            <ArrowLeft size={16} /> {t('picture.back')}
          </Btn>
          <div className="min-w-0 flex items-baseline gap-2 truncate">
            <h1 className="text-[15px] font-semibold truncate" title={record.displayName}>{record.displayName}</h1>
            <span className="text-xs text-mute truncate" data-testid="picture-header-meta">
              {t('picture.headerMeta', {
                lang: langName(lang, uiLang, lang),
                items: activeItems.length,
                cards: reviewCount,
              })}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <PictureBackToVideo source={pic?.source} onJump={onJumpToVideo} />
          <Seg<PicturePracticeMode>
            size="sm"
            value={session.mode}
            onChange={session.switchMode}
            options={[
              { value: 'explore', label: t('picture.modeExplore') },
              { value: 'tap', label: t('picture.modeTap') },
              { value: 'type', label: t('picture.modeType') },
            ]}
          />
          <Btn
            size="sm"
            tone={editing ? 'ink' : 'white'}
            flat={!editing}
            onClick={() => {
              const next = !editing;
              if (next) dequeueBeforeEdit();
              setEditing(next);
              setDrawing(false);
              if (next) {
                session.clearAdvance();
                session.setMode('explore');
                session.setRoundDone(false);
                session.setAnswered(false);
              }
            }}
          >
            {editing ? t('picture.editDone') : t('picture.editBoxes')}
          </Btn>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto isolate">
        <div className="max-w-[920px] mx-auto px-5 py-4 space-y-3">
          <PictureStage
            imgSrc={imgSrc}
            imageMissing={imageMissing}
            items={activeItems}
            mode={session.mode}
            editing={editing}
            drawing={drawing}
            selectedSlot={selectedSlot}
            targetSlot={session.targetSlot}
            tapFocusSlot={session.tapFocusSlot}
            answered={session.answered}
            wrongSlot={session.wrongSlot}
            detecting={detecting}
            detectQueued={queued}
            detectError={pic?.detect?.error}
            onImageError={() => setImageMissing(true)}
            onRepickImage={() => void handleRepickImage()}
            onRetryDetect={handleRetryDetect}
            onEnterEdit={() => { dequeueBeforeEdit(); setEditing(true); session.setMode('explore'); }}
            onStageClick={session.handleStageClick}
            onSelectSlot={setSelectedSlot}
            onMoveBox={handleMoveBox}
            onDeleteBox={handleDeleteBox}
            onAddBox={handleAddBox}
          />

          <PictureCard
            lang={lang}
            mode={session.mode}
            editing={editing}
            drawing={drawing}
            roundDone={session.roundDone}
            items={activeItems}
            goneItems={goneItems}
            selectedItem={session.selectedItem}
            targetItem={session.targetItem}
            answered={session.answered}
            firstTry={session.firstTry}
            inputVal={session.inputVal}
            inputWrongTick={session.inputWrongTick}
            nearResult={session.nearResult}
            roundTotal={session.order.length}
            roundRight={session.roundRight}
            missedItems={session.missedItems}
            hasCard={hasCard}
            canAiFill={canAiFill}
            fillingSlot={fillingSlot}
            progressLabel={session.progressLabel}
            onSayWord={session.sayWord}
            onSaySentence={session.saySentence}
            onLookupWord={openLookup}
            onAddReview={handleAddReview}
            onDismiss={dismiss.dismissOne}
            keepOnlyCount={dismiss.keepOnlyCount}
            onKeepOnlyAdded={dismiss.keepOnlyAdded}
            onBatchAddReview={(list) => void handleBatchAddReview(list)}
            onInputChange={session.setInputVal}
            onSubmitType={session.handleSubmitType}
            onReveal={session.handleReveal}
            onNext={session.advanceQuestion}
            onRestartRound={() => session.startQuiz(session.mode === 'type' ? 'type' : 'tap')}
            onSwitchQuizMode={() => session.startQuiz(session.mode === 'type' ? 'tap' : 'type')}
            onToggleDrawing={() => setDrawing(d => !d)}
            onEditItem={handleEditItem}
            onFillBoxAi={(slot) => void handleFillBoxAi(slot)}
            onRemoveGone={handleRemoveGone}
          />
        </div>
      </main>

      {!editing && dismiss.undoView}
      {(() => {
        const deletedTop = deletedUndoStack[deletedUndoStack.length - 1];
        return deletedTop ? (
          <UndoToast
            nonce={deletedTop.nonce}
            message={t('picture.editDeletedToast', { word: deletedTop.item.word || `#${deletedTop.item.slot}` })}
            undoLabel={t('picture.editUndo')}
            onUndo={() => { void handleUndoDelete(); }}
            onDismiss={clearDeletedUndo}
          />
        ) : null;
      })()}

      {def.word && (
        <DefinitionPanel
          def={def}
          onClose={closeDef}
          onExplain={explain}
          onKeepWord={handleKeepFromLookup}
          say={{ videoId: record.id, text: lookupCtx, start: lookupSlot, end: lookupSlot, source: null }}
          at={{ videoId: record.id, start: lookupSlot, slotWord: lookupItem?.word }}
          phraseTip={false}
        />
      )}
    </div>
  );
};

export default PicturePage;
