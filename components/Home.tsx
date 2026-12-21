import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { MoreHorizontal, Loader2 } from 'lucide-react';
import { LearningMode, VideoRecord } from '../types';
import * as VideoStorage from '../utils/videoStorage';
import { getLastWay, getLibraryFilter, getPictureWords, getPracticeConfig, saveLibraryFilter, type LibraryFilter } from '../utils/storage';
import { getSegmentWatchLen, segmentWatchVersion, subscribeSegmentWatch } from '../utils/segmentWatch';
import { cardFinished, cardModeKey, cardWhere, continueModeLabel } from '../utils/lastWayCard';
import { isImage, isTextOnly } from '../utils/mediaKind';
import { epubSupported, fileNameFromPath, isPictureFile, isVideoFile, listenDragDrop } from '../utils/desktop';
import { groupBookshelf } from '../utils/bookChapters';
import { canConvertRetry, canYouTubeLogin, formatImportError, openYouTubeLogin, retryImport, subscribeImportJobs } from '../utils/importJob';
import { Btn, Menu, MenuItem, Seg, inputCls } from './ui';
import { DECK_LANGS, langName, videoLang } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { dialog } from './Dialog';
import { useT, useLang, type DictKey } from '../utils/i18n';
import AddVideo from './AddVideo';
import AddArticle from './AddArticle';
import { isPictureGenPending, pictureMenuItems, pictureShelfWhere, useHomePictures } from './HomePictureParts';
import { calcPictureProgress } from '../utils/picture/progress';
import { usePicturePaste } from '../hooks/usePicturePaste';
import { canCloze } from '../utils/aiDrills';
import { getPrepJob, prepStatus, prepareBreakdowns, subscribePrep } from '../utils/breakdownPrep';
import { Listen, PodcastPicker, Reader } from '@pro';
import { clozeStatus, getClozeJob, linesOf, prepareCloze, subscribeCloze } from '../utils/clozePrep';
import { getSegJob, subscribeSeg } from '../utils/jaSegments';
import { deckCounts, getAllCards, subscribeCards } from '../utils/review';
import { subscribeSyncApplied } from '../utils/syncEngine';
import { getSyncAudioSnapshot, subscribeSyncAudio } from '../utils/syncAudio';
import { audioSyncBadgeText, audioSyncMenuItem } from './SyncAudioMenu';
import { KeepOldSubtitles, retranscribeMenuItem } from './RetranscribeMenu';
import { STAGE_KEYS, buildShelfPositions, composeShelf, filterCounts, matchesLibraryFilter, type UnifiedShelfEntry } from './HomeShelfHelpers';
import { deleteRecordFlow } from './homeDelete';
import GrowthArchiveModal from './GrowthArchiveModal';
import HomeEmpty from './HomeEmpty';
import { useHomeBooks } from './BookCard';
import BookTocModal from './BookTocModal';
import HomeMain from './HomeMain';
import { useHomeShelf } from './useHomeShelf';
import { useKeepRelease } from './useKeepRelease';
import { getHomeNav, setHomeNav, type HomeNav } from './homeNav';
import HomePlaylistLink from './HomePlaylistLink';
import PlaylistHub from './PlaylistHub';
import { useYouTubeEntry } from '../utils/youtube';
import HomeMarkBanner, { type WatchExitHint } from './HomeMarkBanner';
import type { HomeLayoutProps } from './HomeLayoutParts';
import type { WatchInitialReplay } from '../utils/markReplayPure';
import { useRecordsVocabPct } from '../utils/vocabBrain';

// Unified Learn shelf: videos, audio files, podcast episodes, articles, and collapsed EPUB books.
interface HomeProps {
  onResume: (record: VideoRecord, mode: LearningMode, practiceOnly?: boolean) => void | Promise<void>;
  onReplayMarks?: (record: VideoRecord, initial: WatchInitialReplay) => void;
  onOpenWay?: (record: VideoRecord, way: 'watch' | 'read', startSec?: number) => void; // Learn's direct watch / read-subtitles buttons
  onOtherWay: (record: VideoRecord) => void; // "…" → another way: the start panel
  onEmptyChange?: (empty: boolean) => void;
  exitHint?: WatchExitHint | null;
  onDismissExitHint?: () => void;
  addAsked?: boolean; onAddHandled?: () => void;
  podcastAsked?: boolean; onPodcastHandled?: () => void;
  articleAsked?: boolean; onArticleHandled?: () => void;
  epubAsked?: boolean; onEpubHandled?: () => void;
  pictureAsked?: boolean; onPictureHandled?: () => void;
  onOpenPictureSettings?: () => void;
}

type PrepInfo = { eligible: number; missing: number };
const SRT_EXT = /\.srt$/i;

const Home: React.FC<HomeProps> = ({ onResume, onReplayMarks, onOpenWay, onOtherWay, onEmptyChange, exitHint, onDismissExitHint, addAsked, onAddHandled, podcastAsked, onPodcastHandled, articleAsked, onArticleHandled, epubAsked, onEpubHandled, pictureAsked, onPictureHandled, onOpenPictureSettings }) => {
  const t = useT();
  const lang = useLang();
  const audioSnap = useSyncExternalStore(subscribeSyncAudio, getSyncAudioSnapshot);
  const pictureWordsOn = getPictureWords();
  const [videos, setVideos] = useState<VideoRecord[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [filter, setFilterState] = useState<LibraryFilter>(getLibraryFilter);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ path: string | null; srt?: string | null } | null>(null);
  const [addingArticle, setAddingArticle] = useState(false);
  const [pickingPodcast, setPickingPodcast] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [nav, setNav] = useState<HomeNav>(getHomeNav); // cover or library, its filters: kept while practising (components/homeNav.ts)
  const patchNav = useCallback((p: Partial<HomeNav>) => { setHomeNav(p); setNav(getHomeNav()); }, []);
  // 「YouTube 清单」 (docs/youtube.md「播放清单」): null = closed; url = a list to open straight away.
  const [playlist, setPlaylist] = useState<{ url?: string } | null>(null);
  const ytOn = useYouTubeEntry();
  const playlistOn = ytOn && playlist !== null;
  const openPlaylists = useCallback((url?: string) => setPlaylist({ url }), []);
  const [dragOver, setDragOver] = useState(false);
  const [prep, setPrep] = useState<Map<string, PrepInfo>>(new Map());
  const [cloze, setCloze] = useState<Map<string, PrepInfo>>(new Map());
  const [prepTick, setPrepTick] = useState(0);

  const setFilter = useCallback((f: LibraryFilter) => { setFilterState(f); saveLibraryFilter(f); }, []);
  const knownIds = useRef<Set<string> | null>(null);
  const allRecords = useMemo(() => (videos ?? []).filter(v => pictureWordsOn || !isImage(v)), [videos, pictureWordsOn]);
  const allEmpty = videos !== null && allRecords.length === 0;
  useEffect(() => { onEmptyChange?.(allEmpty); }, [allEmpty, onEmptyChange]);
  // Never let a remembered filter hide a newly added item or linger on an empty library.
  useEffect(() => {
    if (!videos) return;
    const ids = new Set(allRecords.map(v => v.id));
    if (knownIds.current) {
      const added = allRecords.filter(v => !knownIds.current!.has(v.id));
      if (added.length && filter !== 'all' && added.some(v => !matchesLibraryFilter(v, filter))) {
        setFilter('all');
      }
    }
    knownIds.current = ids;
    if ((allRecords.length === 0 && filter !== 'all') || (!pictureWordsOn && filter === 'image')) setFilter('all');
  }, [videos, allRecords, pictureWordsOn, filter, setFilter]);
  const loadVideos = useCallback(() => {
    setLoadFailed(false);
    VideoStorage.getAllVideoRecords().then(setVideos).catch(err => { console.error(err); setLoadFailed(true); });
  }, []);
  const homePic = useHomePictures({ pictureWordsOn, lang, filter, setFilter, loadVideos, onResume, onOpenPictureSettings });
  useEffect(() => {
    if (!addAsked) return;
    setPickingPodcast(false); setAddingArticle(false); homePic.closeAddPicture(); setAdding(prev => prev ?? { path: null }); onAddHandled?.();
  }, [addAsked, onAddHandled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!podcastAsked) return;
    if (PodcastPicker) { setAdding(null); setAddingArticle(false); homePic.closeAddPicture(); setPickingPodcast(true); }
    onPodcastHandled?.();
  }, [podcastAsked, onPodcastHandled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!articleAsked) return;
    setAdding(null); setPickingPodcast(false); homePic.closeAddPicture(); setAddingArticle(true); onArticleHandled?.();
  }, [articleAsked, onArticleHandled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!pictureAsked) return;
    if (pictureWordsOn) { setAdding(null); setPickingPodcast(false); setAddingArticle(false); homePic.openAddPicture(null); }
    onPictureHandled?.();
  }, [pictureAsked, pictureWordsOn, onPictureHandled]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasAi = canCloze();
  const sectionLength = getPracticeConfig().sectionLength;
  const segVer = useSyncExternalStore(subscribeSegmentWatch, segmentWatchVersion);
  const segLen = getSegmentWatchLen();
  const vocabPcts = useRecordsVocabPct(videos);
  const shelfPosition = useMemo(() => buildShelfPositions(videos, !!Listen), [videos, sectionLength, segLen, segVer]); // eslint-disable-line react-hooks/exhaustive-deps
  const counts = useMemo(() => filterCounts(allRecords), [allRecords]);
  const showFilter = allRecords.length > 0;
  const activeFilter: LibraryFilter = showFilter && (pictureWordsOn || filter !== 'image') ? filter : 'all';
  const shown = useMemo(() => allRecords.filter(v => matchesLibraryFilter(v, activeFilter)), [allRecords, activeFilter]);
  const bookEntries = useMemo(() => groupBookshelf(shown, vocabPcts), [shown, vocabPcts]);
  const entries = useMemo(() => composeShelf(bookEntries), [bookEntries]);
  const allBookEntries = useMemo(() => groupBookshelf(allRecords, vocabPcts), [allRecords, vocabPcts]);
  const allEntries = useMemo(() => composeShelf(allBookEntries), [allBookEntries]);
  // The table of contents is looked up in the whole library: the focus lead ignores the type filter.
  const { tocBook, openToc, closeToc, openChapter, handleImportEpub, handleDeleteBook } = useHomeBooks({
    allRecords, entries: allBookEntries, filter, setFilter, loadVideos, setVideos, setDeletingId, onResume, epubAsked, onEpubHandled,
  });
  usePicturePaste({
    enabled: pictureWordsOn && !adding && !addingArticle && !pickingPodcast && !archiveOpen && !tocBook && !homePic.isModalOpen,
    ignoreWhenDialogOpen: true,
    onPasteImages: files => { void homePic.handlePasteOnHome(files, allRecords, t); },
  });
  useEffect(() => {
    loadVideos();
    const offImport = subscribeImportJobs(loadVideos), offSync = subscribeSyncApplied(loadVideos);
    return () => { offImport(); offSync(); };
  }, [loadVideos]);

  // Global drag-and-drop works regardless of the active filter tab.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listenDragDrop({
      onHover: () => setDragOver(true),
      onLeave: () => setDragOver(false),
      onDrop: (paths) => {
        setDragOver(false);
        const pics = pictureWordsOn ? paths.filter(isPictureFile) : [];
        if (pics.length > 0) { setPickingPodcast(false); setAdding(null); setAddingArticle(false); homePic.openAddPicture(pics); return; }
        const epub = epubSupported() ? paths.find(p => /\.epub$/i.test(fileNameFromPath(p))) : undefined;
        if (epub) { handleImportEpub(epub).catch(console.error); return; }
        const video = paths.find(isVideoFile);
        const srt = paths.find(p => SRT_EXT.test(fileNameFromPath(p)));
        if (video || srt) {
          setPickingPodcast(false);
          setAdding(prev => ({ path: video ?? prev?.path ?? null, srt: srt ?? prev?.srt ?? null }));
        }
      },
    }).then(fn => { if (cancelled) fn(); else unlisten = fn; });
    return () => { cancelled = true; unlisten?.(); };
  }, [handleImportEpub, pictureWordsOn]); // eslint-disable-line react-hooks/exhaustive-deps

  const [remembered, setRemembered] = useState(0);
  useEffect(() => {
    const load = () => getAllCards().then(cards => setRemembered(deckCounts(cards).line.remembered)).catch(() => {});
    load();
    return subscribeCards(load);
  }, []);

  useEffect(() => {
    const bump = () => setPrepTick(n => n + 1);
    const offs = [subscribePrep(bump), subscribeCloze(bump), subscribeSeg(bump)];
    return () => offs.forEach(off => off());
  }, []);

  const statusSeq = useRef({ started: 0, applied: 0 });
  useEffect(() => {
    if (!hasAi || !videos) return;
    const seq = statusSeq.current, mine = ++seq.started;
    const ready = videos.filter(v => !v.importJob && v.subtitleText);
    Promise.all(ready.map(async v => [v.id, await prepStatus(v.id, v.subtitleText, lang), await clozeStatus(v.id, v.subtitleText)] as const))
      .then(rows => {
        if (mine < seq.applied) return;
        seq.applied = mine;
        setPrep(new Map(rows.map(([id, b]) => [id, b])));
        setCloze(new Map(rows.map(([id, , c]) => [id, c])));
      })
      .catch(() => {});
  }, [videos, lang, hasAi, prepTick]);

  const closeAdd = useCallback(() => { setAdding(null); loadVideos(); }, [loadVideos]);
  const closeArticle = useCallback(() => { setAddingArticle(false); loadVideos(); }, [loadVideos]);
  const closePodcast = useCallback(() => { setPickingPodcast(false); loadVideos(); }, [loadVideos]);

  const handleYouTubeLogin = async () => {
    try {
      await openYouTubeLogin();
      dialog.alert(t('home.ytLoginTitle'), t('home.ytLoginBody'));
    } catch (e) {
      dialog.alert(t('home.ytLoginFailTitle'), String(e).includes('missing:') ? t('home.ytLoginNoChrome') : t('home.ytLoginFailBody'));
    }
  };

  const handleRetry = async (v: VideoRecord, convert = false) => {
    setRetryingId(v.id);
    try { await retryImport(v.id, convert); }
    catch (e) { console.error(e); dialog.alert(t('home.retryFailTitle'), t('home.retryFailBody')); }
    finally { setRetryingId(null); }
  };

  const handleDelete = (v: VideoRecord) => deleteRecordFlow(v, {
    t, setDeletingId, dropRecord: id => setVideos(prev => (prev ? prev.filter(x => x.id !== id) : prev)),
  });

  const jobLabel = (job: NonNullable<VideoRecord['importJob']>) => t(STAGE_KEYS[job.stage], { pct: job.percent ?? 0 });
  const modeName = (m: LearningMode) => (m === LearningMode.BLUR ? t('home.blur') : t('home.dictate'));
  const lastMode = (v: VideoRecord) => v.learningMode ?? LearningMode.DICTATION;
  const cardMode = (v: VideoRecord) => t(cardModeKey(v, getLastWay(v.id), !!Listen));
  const otherMode = (v: VideoRecord) => (lastMode(v) === LearningMode.BLUR ? LearningMode.DICTATION : LearningMode.BLUR);
  const picSlots = (v: VideoRecord) => homePic.picCardSlots.get(v.id);
  const where = (v: VideoRecord) => (isImage(v) ? pictureShelfWhere(v, picSlots(v), t) : cardWhere(v, shelfPosition.get(v.id), t));
  const finished = (v: VideoRecord) => (isImage(v) ? calcPictureProgress(v, picSlots(v)).finished : cardFinished(where(v).pct, shelfPosition.get(v.id)));

  const prepItem = (job: { done: number; total: number } | undefined, info: PrepInfo | undefined, kind: 'Breakdown' | 'Cloze', start: () => Promise<unknown>): MenuItem | null => {
    if (job) return { label: t(`home.prep${kind}Running`, { done: job.done, total: job.total || '…' }), onClick: () => {}, disabled: true };
    if (!info || info.eligible === 0) return null;
    if (info.missing === 0) return { label: t(`home.prep${kind}Ready`), onClick: () => {}, disabled: true };
    return {
      label: info.missing < info.eligible ? t(`home.prep${kind}More`, { n: info.missing }) : t(`home.prep${kind}`),
      title: t(`home.prep${kind}Title`),
      onClick: () => { start().catch(err => console.error(err)); },
    };
  };

  const prepLine = (v: VideoRecord) => {
    if (v.importJob) return null;
    const parts: string[] = [];
    if (hasAi) {
      const seg = getSegJob(v.id);
      if (seg?.total) parts.push(t('home.prepSegmentRunning', { done: seg.done, total: seg.total }));
      const one = (job: { done: number; total: number } | undefined, info: PrepInfo | undefined, kind: 'Breakdown' | 'Cloze') => {
        if (job) parts.push(t(`home.prep${kind}Running`, { done: job.done, total: job.total || '…' }));
        else if (info && info.eligible > 0 && info.missing < info.eligible)
          parts.push(info.missing === 0 ? t(`home.prep${kind}Done`) : t(`home.prep${kind}Part`, { done: info.eligible - info.missing, total: info.eligible }));
      };
      one(getPrepJob(v.id), prep.get(v.id), 'Breakdown');
      one(getClozeJob(v.id), cloze.get(v.id), 'Cloze');
    }
    const audioNote = audioSyncBadgeText(v, audioSnap, t);
    if (audioNote) parts.push(audioNote);
    const knownPct = vocabPcts.get(v.id);
    if (knownPct !== undefined) parts.push(t('vocab.knownPct', { n: knownPct }));
    return parts.length ? <span> · {parts.join(' · ')}</span> : null;
  };

  const menuFor = (v: VideoRecord): MenuItem[] => {
    const own = shelf.menuItems(v);
    const mine = own.length ? [...own, 'divider' as const] : [];
    if (isImage(v)) {
      return [...mine, ...pictureMenuItems(v, {
        deleting: deletingId === v.id,
        onRedetect: () => homePic.redetectPicture(v),
        onRename: () => homePic.setRenamingPic(v),
        onDelete: () => handleDelete(v),
        t,
      })];
    }
    const items: MenuItem[] = [...mine];
    if (!v.importJob) {
      if (!isTextOnly(v)) {
        items.push({ label: t('home.otherWay'), onClick: () => onOtherWay(v) });
        if (!v.podcast) items.push({ label: t('home.practiceAs', { mode: modeName(otherMode(v)) }), onClick: () => onResume(v, otherMode(v), true) });
      }
      if (hasAi) {
        const b = prepItem(getPrepJob(v.id), prep.get(v.id), 'Breakdown', () => prepareBreakdowns(v.id, v.subtitleText, lang));
        const c = prepItem(getClozeJob(v.id), cloze.get(v.id), 'Cloze', () => prepareCloze(v.id, linesOf(v.subtitleText)));
        if (b) items.push(b);
        if (c) items.push(c);
      }
      const a = audioSyncMenuItem(v, audioSnap, t);
      if (a) items.push(a);
      const redo = retranscribeMenuItem(v, loadVideos);
      if (redo) items.push(redo);
      if (items.length > 0) items.push('divider');
      const keep = keepRel.menuItem(v);
      if (keep) items.push(keep, 'divider');
    }
    items.push({ label: t('home.deleteRecordTitle'), onClick: () => handleDelete(v), disabled: deletingId === v.id });
    return items;
  };

  const setVideoLang = async (v: VideoRecord, value: string) => {
    await VideoStorage.patchVideoRecord(v.id, { lang: (value || undefined) as DictLang | undefined });
    VideoStorage.getAllVideoRecords().then(setVideos).catch(console.error);
  };
  const langRow = (v: VideoRecord) => !v.importJob && !isImage(v) && (
    <label className="flex items-center gap-2.5 mt-1.5 mx-1 px-1.5 pt-2.5 pb-1 border-t border-line text-sm text-mute">
      <span className="shrink-0">{t('deck.videoLang')}</span>
      <select value={v.lang ?? ''} onChange={e => { setVideoLang(v, e.target.value).catch(console.error); }} className={`${inputCls} !h-8`}>
        <option value="">{t('deck.auto', { lang: langName(videoLang({ ...v, lang: undefined }), lang, t('deck.unsorted')) })}</option>
        {DECK_LANGS.filter(l => l !== 'other').map(l => <option key={l} value={l}>{langName(l, lang, '')}</option>)}
      </select>
    </label>
  );

  const more = (v: VideoRecord, size: 'sm' | 'lg' = 'sm') => (
    <Menu items={menuFor(v)} footer={langRow(v)} trigger={(open, toggle) => (
      <Btn square size={size === 'lg' ? 'md' : size} flat onClick={toggle} title={t('home.more')} aria-label={t('home.more')} className={open ? '!bg-shade !text-ink' : ''}>
        {deletingId === v.id ? <Loader2 size={16} className="animate-spin" /> : <MoreHorizontal size={16} />}
      </Btn>
    )} />
  );

  const jobStatus = (v: VideoRecord) => {
    if (isImage(v)) return homePic.jobStatus(v, t);
    const job = v.importJob!;
    if (!job.error) return null;
    return (
      <p className="mt-1 text-xs text-mute">
        {formatImportError(job.error)}
        {canYouTubeLogin(job.error) && <><span className="mx-2 text-mute">·</span><button type="button" onClick={handleYouTubeLogin} className="text-ink hover:underline underline-offset-4">{t('home.ytLogin')}</button></>}
        {canConvertRetry(job) && <><span className="mx-2 text-mute">·</span><button type="button" onClick={() => handleRetry(v, true)} disabled={retryingId === v.id} className="text-ink hover:underline underline-offset-4 disabled:opacity-40">{t('home.retryConvert')}</button></>}
        <span className="mx-2 text-mute">·</span><button type="button" onClick={() => handleRetry(v)} disabled={retryingId === v.id} className="text-ink hover:underline underline-offset-4 disabled:opacity-40">{t('home.retry')}</button>
        <KeepOldSubtitles v={v} onChanged={loadVideos} />
      </p>
    );
  };

  const filterTabs: [LibraryFilter, DictKey, number][] = [
    ['all', 'home.filterAll', counts.all],
    ['video', 'home.filterVideo', counts.video],
    ...(PodcastPicker || counts.podcast > 0 ? [['podcast', 'home.filterPodcast', counts.podcast] as [LibraryFilter, DictKey, number]] : []),
    ['article', 'home.filterArticle', counts.article],
    ...(pictureWordsOn ? [['image', 'picture.filterLabel', counts.image] as [LibraryFilter, DictKey, number]] : []),
  ];
  const pickSeg = (v: LibraryFilter | 'playlist') => {
    if (v === 'playlist') { openPlaylists(); return; }
    setPlaylist(null); patchNav({ library: true }); setFilter(v);
  };
  const filterSeg = showFilter ? (
    <Seg<LibraryFilter | 'playlist'> size="sm" value={playlistOn ? 'playlist' : activeFilter} onChange={pickSeg} options={[
      ...filterTabs.map(([value, key, n]) => ({
        value, label: <span className="inline-flex items-center gap-1.5">{t(key)}<span className="text-mute tabular-nums">{n}</span></span>,
      })),
      ...(ytOn ? [{ value: 'playlist' as const, label: t('playlist.filter') }] : []),
    ]} />
  ) : null;

  const shelf = useHomeShelf({
    onPin: () => patchNav({ picked: {} }),
    hasReader: !!Reader, records: allRecords, shelfPosition, back: nav.library ? 'library' : 'home',
    resumeLabel: v => (finished(v) ? t('home.finished') : continueModeLabel(v, cardMode(v), t)),
    onResume: v => onResume(v, lastMode(v)), onReplayMarks, onOpenWay,
  });
  const keepRel = useKeepRelease(videos, shelf.kept, loadVideos);
  const isPending = useCallback((e: UnifiedShelfEntry) => e.kind === 'single' && (!!e.record.importJob || isPictureGenPending(e.record)), []);
  const layoutProps: HomeLayoutProps = {
    remembered,
    onOpenArchive: () => setArchiveOpen(true),
    deletingId,
    where,
    finished,
    watched: shelf.done,
    cardMode,
    prepLine,
    more,
    jobLabel,
    jobStatus,
    onResume: v => onResume(v, lastMode(v)),
    onReplayMarks,
    onOpenChapter: openChapter,
    onOpenToc: openToc,
    onDeleteBook: handleDeleteBook,
  };

  return (
    <div>
      {dragOver && (
        <div className="fixed inset-3 z-[70] rounded-2xl border-2 border-dashed border-accent bg-paper/90 flex items-center justify-center pointer-events-none fade-in">
          <p className="text-3xl font-semibold text-ink">{t('home.dropRelease')}</p>
        </div>
      )}
      {adding && <AddVideo initialPath={adding.path} initialSrt={adding.srt ?? null} onClose={closeAdd} onOpenPlaylist={ytOn ? url => { closeAdd(); openPlaylists(url); } : undefined} onPractice={rec => { if (filter === 'podcast' || filter === 'article') setFilter('all'); onResume(rec, LearningMode.DICTATION); }} />}
      {addingArticle && <AddArticle onClose={closeArticle} onCreated={rec => { setAddingArticle(false); loadVideos(); if (filter !== 'all' && filter !== 'article') setFilter('all'); onResume(rec, LearningMode.DICTATION); }} />}
      {homePic.modals(t)}
      {pickingPodcast && PodcastPicker && <PodcastPicker onClose={closePodcast} onOpen={r => { setPickingPodcast(false); if (filter === 'video' || filter === 'article') setFilter('all'); onResume(r, lastMode(r)); }} />}

      {videos === null && loadFailed ? (
        <div className="pt-28 flex flex-col items-center text-center">
          <p className="text-2xl font-semibold">{t('home.loadFailTitle')}</p>
          <p className="mt-3 text-sm text-mute max-w-sm leading-relaxed">{t('home.loadFailBody')}</p>
          <Btn tone="accent" className="mt-6" onClick={loadVideos}>{t('home.loadRetry')}</Btn>
        </div>
      ) : videos === null ? (
        <div className="pt-24 flex justify-center text-mute"><Loader2 className="animate-spin" size={20} /></div>
      ) : playlistOn ? (
        <PlaylistHub initialUrl={playlist.url} filterSeg={filterSeg} records={allRecords} jobLabel={jobLabel} onOpenRecord={v => onResume(v, lastMode(v))} onBack={() => setPlaylist(null)} />
      ) : allEmpty ? (
        <HomeEmpty kind="all" onOpenPlaylists={() => openPlaylists()} onAddLocal={() => setAdding({ path: null })} onAddPicture={pictureWordsOn ? () => homePic.openAddPicture(null) : undefined} onAddArticle={() => setAddingArticle(true)} onAddEpub={epubSupported() ? () => { handleImportEpub().catch(console.error); } : undefined} onAddPodcast={PodcastPicker ? () => setPickingPodcast(true) : undefined} onOpenStarter={r => onResume(r, lastMode(r))} />
      ) : (
        <HomeMain shelf={shelf} nav={nav} patchNav={patchNav} allEntries={allEntries} entries={entries} records={allRecords}
          isPending={isPending} finished={finished} props={layoutProps} filterSeg={filterSeg} onResetType={() => setFilter('all')}
          extraLink={<HomePlaylistLink onOpen={() => openPlaylists()} />}
          typeEmpty={<HomeEmpty kind={activeFilter === 'podcast' ? 'podcast' : activeFilter === 'article' ? 'article' : activeFilter === 'image' ? 'picture' : 'video'}
            onOpenPlaylists={() => openPlaylists()} onAddLocal={() => setAdding({ path: null })} onAddPicture={pictureWordsOn ? () => homePic.openAddPicture(null) : undefined} onAddArticle={() => setAddingArticle(true)} onAddEpub={epubSupported() ? () => { handleImportEpub().catch(console.error); } : undefined}
            podcastPicker={PodcastPicker ? <PodcastPicker onOpen={r => onResume(r, lastMode(r))} /> : null} onOpenStarter={r => onResume(r, lastMode(r))} />} />
      )}
      {tocBook && <BookTocModal group={tocBook} vocabPcts={vocabPcts} deleting={deletingId === tocBook.bookId} onSelect={openChapter} onDeleteBook={handleDeleteBook} onClose={closeToc} />}
      {archiveOpen && <GrowthArchiveModal onClose={() => setArchiveOpen(false)} />}
      {shelf.toastView}
      {keepRel.view}
      {onReplayMarks && onDismissExitHint && (
        <HomeMarkBanner
          hint={exitHint ?? null}
          onReplay={h => { onDismissExitHint(); onReplayMarks(h.record, { mode: 'session', session: h.session, back: nav.library ? 'library' : 'home' }); }}
          onDismiss={onDismissExitHint}
        />
      )}
    </div>
  );
};

export default Home;
