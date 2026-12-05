// 看图学词全屏练习页外壳（探索 / 听音点图 / 看图打词 / 改框 / 查词弹窗 / 发音），遵循 docs/picture.md §1。
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { PictureBox, PictureItem, VideoRecord } from '../types';
import { useLookup } from '../hooks/useLookup';
import { usePictureDismiss } from '../hooks/usePictureDismiss';
import { usePictureSession } from '../hooks/usePictureSession';
import { keepPictureLookupWord } from '../hooks/useWordMarks';
import { langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { pickPicturePath, pictureFile, pictureImportPath, videoSrcFromPath } from '../utils/desktop';
import { useLang, useT } from '../utils/i18n';
import { addPictureCard, cardForSlot, countPictureReviewSlots } from '../utils/picture/cards';
import { isVisionReady } from '../utils/picture/config';
import { formatPictureError } from '../utils/picture/errors';
import {
  clearDetectNotice,
  getDetectNotice,
  getPictureJobsVersion,
  isDetectingPicture,
  isFillingSlot,
  runDetectJob,
  runFillBlankMeaningsJob,
  runFillSingleBoxJob,
  subscribePictureJobs,
} from '../utils/picture/jobs';
import { editPicture, getPictureRecord } from '../utils/picture/store';
import { IS_WINDOWS } from '../utils/platform';
import { getAllCards, subscribeCards, type ReviewCard } from '../utils/review';
import { usePracticeClock } from '../utils/today';
import DefinitionPanel from './DefinitionPanel';
import PictureCard from './PictureCard';
import PictureStage, { type PicturePracticeMode } from './PictureStage';
import UndoToast from './UndoToast';
import { Btn, Seg, useToast } from './ui';

interface PicturePageProps {
  record: VideoRecord;
  onExit: () => void;
  onOpenPictureSettings?: () => void;
}

const PicturePage: React.FC<PicturePageProps> = ({ record: initialRecord, onExit, onOpenPictureSettings }) => {
  const t = useT();
  const uiLang = useLang();
  usePracticeClock();

  const [record, setRecord] = useState<VideoRecord>(initialRecord);
  const [cards, setCards] = useState<ReviewCard[]>([]);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const addingSlots = useRef(new Set<number>());
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [imageMissing, setImageMissing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState<number | null>(null);
  const [deletedUndo, setDeletedUndo] = useState<{ item: PictureItem; nonce: number } | null>(null);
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

  const dismissRef = useRef<(item: PictureItem) => void>(() => {});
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
    onAddReview: handleAddReview,
    onDismiss: (item) => dismissRef.current(item),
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

  // English UI on built-in packs: silently fill blank English meanings in background if AI is configured.
  const autoFillStarted = useRef('');
  useEffect(() => {
    if (uiLang !== 'en' || !pic?.pack || !isVisionReady()) return;
    if (autoFillStarted.current === record.id) return;
    if (!activeItems.some(it => !it.meaning.trim())) return;
    autoFillStarted.current = record.id;
    void runFillBlankMeaningsJob(record.id, { uiLang: 'en' });
  }, [uiLang, pic?.pack, record.id, activeItems]);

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

  const handleMoveBox = useCallback((slot: number, box: PictureBox) => {
    void applyEdit(cur => ({ ...cur, items: cur.items.map(it => (it.slot === slot ? { ...it, box } : it)) }));
  }, [applyEdit]);

  const handleDeleteBox = useCallback((slot: number) => {
    const target = activeItems.find(it => it.slot === slot);
    if (!target) return;
    if (selectedSlot === slot) setSelectedSlot(null);
    setDeletedUndo({ item: target, nonce: Date.now() });
    void applyEdit(cur => ({ ...cur, items: cur.items.filter(it => it.slot !== slot) }));
  }, [activeItems, selectedSlot, applyEdit]);

  const handleUndoDelete = useCallback(() => {
    if (!deletedUndo) return;
    const restored = deletedUndo.item;
    setDeletedUndo(null);
    setSelectedSlot(restored.slot);
    void applyEdit(cur => (cur.items.some(it => it.slot === restored.slot) ? cur : { ...cur, items: [...cur.items, restored] }));
  }, [deletedUndo, applyEdit]);

  const handleAddBox = useCallback((box: PictureBox) => {
    setDrawing(false);
    let createdSlot: number | null = null;
    void applyEdit(cur => {
      const slot = Math.max(cur.nextSlot, ...cur.items.map(it => it.slot + 1), 0);
      createdSlot = slot;
      return { ...cur, items: [...cur.items, { slot, word: '', meaning: '', box }], nextSlot: slot + 1 };
    }).then(() => { if (createdSlot !== null) setSelectedSlot(createdSlot); });
  }, [applyEdit]);

  const handleEditItem = useCallback((slot: number, patch: Partial<PictureItem>) => {
    void applyEdit(cur => ({ ...cur, items: cur.items.map(it => (it.slot === slot ? { ...it, ...patch } : it)) }));
  }, [applyEdit]);

  const handleRemoveGone = useCallback((slot: number) => {
    void applyEdit(cur => ({ ...cur, items: cur.items.filter(it => it.slot !== slot) }));
  }, [applyEdit]);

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
      sayToast(err instanceof Error ? err.message : String(err));
    }
  }, [applyEdit, sayToast]);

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

  const handleKeepFromLookup = useCallback(async (word: string, definition: string, example: string, ai: string) => {
    const item = activeItems.find(it => it.slot === lookupSlot);
    if (!item) return;
    return keepPictureLookupWord({
      videoId: record.id,
      videoName: record.displayName,
      slot: item.slot,
      word: item.word || word,
      definition,
      fallbackMeaning: item.meaning,
      fallbackPhonetic: item.phonetic,
      example: example.trim() || item.sentenceMeaning || '',
      sentence: item.sentence?.trim() || item.word || word,
      ai,
      lang,
    });
  }, [activeItems, lookupSlot, record.id, record.displayName, lang]);

  const detecting = isDetectingPicture(record.id);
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
            answered={session.answered}
            wrongSlot={session.wrongSlot}
            detecting={detecting}
            detectError={pic?.detect?.error}
            onImageError={() => setImageMissing(true)}
            onRepickImage={() => void handleRepickImage()}
            onRetryDetect={handleRetryDetect}
            onEnterEdit={() => { setEditing(true); session.setMode('explore'); }}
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
      {deletedUndo && (
        <UndoToast
          nonce={deletedUndo.nonce}
          message={t('picture.editDeletedToast', { word: deletedUndo.item.word || `#${deletedUndo.item.slot}` })}
          undoLabel={t('picture.editUndo')}
          onUndo={handleUndoDelete}
          onDismiss={() => setDeletedUndo(null)}
        />
      )}

      {def.word && (
        <DefinitionPanel
          def={def}
          onClose={closeDef}
          onExplain={explain}
          onKeepWord={handleKeepFromLookup}
          say={{ videoId: record.id, text: lookupCtx, start: lookupSlot, end: lookupSlot, source: null }}
          at={{ videoId: record.id, start: lookupSlot }}
          phraseTip={false}
        />
      )}
    </div>
  );
};

export default PicturePage;
