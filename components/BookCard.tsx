// 书架上的折叠电子书卡片（大封面样式的主推大卡与网格小卡；封面按需从本地 <ownDir>/covers/ 渲染，绝不存 base64）。
import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, List, Loader2, MoreHorizontal, Play } from 'lucide-react';
import { LearningMode, type VideoRecord } from '../types';
import type { BookGroup, ShelfEntry } from '../utils/bookChapters';
import { resolveBookCoverSrc } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { confirmAndDeleteBook, importEpubInteractive } from '../utils/importEpub';
import type { LibraryFilter } from '../utils/storage';
import * as VideoStorage from '../utils/videoStorage';
import { dialog } from './Dialog';
import { Btn, Menu, Stamp, type MenuItem } from './ui';

const coverCache = new Map<string, Promise<string | null>>();

function loadBookCover(bookId: string): Promise<string | null> {
  let hit = coverCache.get(bookId);
  if (!hit) {
    hit = resolveBookCoverSrc(bookId).catch(() => null);
    coverCache.set(bookId, hit);
  }
  return hit;
}

export function clearBookCoverCache(bookId: string): void {
  coverCache.delete(bookId);
}

export const BookCoverBox: React.FC<{ bookId: string; title: string; className?: string; iconSize?: number; children?: React.ReactNode }> = ({
  bookId, title, className = 'aspect-video rounded-xl', iconSize = 26, children,
}) => {
  const [src, setSrc] = useState<string | null>(null);
  const [ok, setOk] = useState(true);

  useEffect(() => {
    let live = true;
    setOk(true);
    loadBookCover(bookId).then(url => { if (live) setSrc(url); });
    return () => { live = false; };
  }, [bookId]);

  return (
    <div className={`relative overflow-hidden bg-shade flex items-center justify-center ${className}`}>
      {src && ok ? (
        <img src={src} alt={title} onError={() => setOk(false)} className="h-[78%] aspect-[2/3] rounded-lg object-cover shadow-card" />
      ) : (
        <div className="flex flex-col items-center gap-1.5 text-mute">
          <BookOpen size={iconSize} strokeWidth={1.75} />
        </div>
      )}
      {children}
    </div>
  );
};

export const BookMoreMenu: React.FC<{
  group: BookGroup;
  deleting?: boolean;
  size?: 'sm' | 'lg';
  btnClassName?: string;
  onOpenChapter: (chapter: VideoRecord) => void;
  onOpenToc: (group: BookGroup) => void;
  onDeleteBook: (group: BookGroup) => void;
}> = ({ group, deleting, size = 'sm', btnClassName = '', onOpenChapter, onOpenToc, onDeleteBook }) => {
  const t = useT();
  const menuItems: MenuItem[] = [
    { label: t('book.tocMenu', { n: group.total }), onClick: () => onOpenToc(group) },
    { label: t('book.continueChapter', { n: group.activeIndex + 1 }), onClick: () => onOpenChapter(group.activeChapter) },
    'divider',
    { label: t('book.deleteWhole'), onClick: () => onDeleteBook(group), disabled: deleting },
  ];
  return (
    <Menu
      items={menuItems}
      trigger={(open, toggle) => (
        <Btn square size={size === 'lg' ? 'md' : size} flat onClick={toggle} title={t('home.more')} aria-label={t('home.more')} className={`${btnClassName} ${open ? '!bg-shade !text-ink' : ''}`}>
          {deleting ? <Loader2 size={16} className="animate-spin" /> : <MoreHorizontal size={16} />}
        </Btn>
      )}
    />
  );
};

interface BookCardProps {
  group: BookGroup;
  variant: 'lead' | 'grid';
  deleting?: boolean;
  onOpenChapter: (chapter: VideoRecord) => void;
  onOpenToc: (group: BookGroup) => void;
  onDeleteBook: (group: BookGroup) => void;
}

const BookCard: React.FC<BookCardProps> = ({ group, variant, deleting, onOpenChapter, onOpenToc, onDeleteBook }) => {
  const t = useT();
  const chapterLabel = t('book.chapterProgress', { current: group.activeIndex + 1, total: group.total });
  const vocabLabel = group.avgVocabPct !== null ? t('vocab.knownPct', { n: group.avgVocabPct }) : null;
  const metaParts = [chapterLabel, ...(vocabLabel ? [vocabLabel] : [])];

  const moreBtn = (size: 'sm' | 'lg' = 'sm') => (
    <BookMoreMenu group={group} deleting={deleting} size={size} onOpenChapter={onOpenChapter} onOpenToc={onOpenToc} onDeleteBook={onDeleteBook} />
  );

  if (variant === 'lead') {
    return (
      <section className="relative" data-book-card={group.bookId}>
        <button type="button" onClick={() => onOpenChapter(group.activeChapter)} className="block w-full" aria-label={t('book.continueChapter', { n: group.activeIndex + 1 })}>
          <BookCoverBox bookId={group.bookId} title={group.title} className="h-[min(52vh,440px)] rounded-[20px]" />
        </button>
        <div className="absolute left-6 right-6 bottom-6 flex items-center gap-5 p-4 pl-5 bg-page rounded-2xl shadow-card">
          <button
            type="button"
            onClick={() => onOpenChapter(group.activeChapter)}
            title={t('book.continueChapter', { n: group.activeIndex + 1 })}
            aria-label={t('book.continueChapter', { n: group.activeIndex + 1 })}
            className="press shrink-0 w-[52px] h-[52px] rounded-full bg-accent text-white flex items-center justify-center"
          >
            <Play size={20} fill="currentColor" className="ml-1" />
          </button>
          <div className="min-w-0 flex-1">
            {group.author && <p className="mb-0.5 text-xs text-mute truncate">{group.author}</p>}
            <p className="text-xl font-semibold leading-snug truncate" title={group.title}>{group.title}</p>
            <div className="mt-2 flex items-center gap-3 text-[13px] text-mute min-w-0">
              <div className="h-[2px] w-[160px] bg-line shrink-0">
                <div className="h-full bg-mute" style={{ width: `${group.progressPct}%` }} />
              </div>
              <span className="truncate">{metaParts.join(' · ')}</span>
            </div>
          </div>
          <Btn size="sm" onClick={() => onOpenToc(group)}>
            <List size={14} /> {t('book.toc')}
          </Btn>
          {moreBtn('lg')}
        </div>
      </section>
    );
  }

  return (
    <li className="group relative min-w-0 focus-within:z-10 hover:z-10" data-book-card={group.bookId}>
      <button type="button" onClick={() => onOpenChapter(group.activeChapter)} className="block w-full text-left">
        <BookCoverBox bookId={group.bookId} title={group.title}>
          <Stamp tone="paper" className="absolute left-2.5 top-2.5 !bg-page/90 border border-line/70 tabular-nums">
            {chapterLabel}
          </Stamp>
          <span className="absolute left-2.5 right-2.5 bottom-2 h-[3px] rounded-full bg-black/15 dark:bg-white/25">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${group.progressPct}%` }} />
          </span>
        </BookCoverBox>
        {group.author && <p className="mt-2.5 -mb-2 text-xs text-mute truncate">{group.author}</p>}
        <p className="mt-2.5 text-[13px] font-medium leading-snug truncate" title={group.title}>{group.title}</p>
      </button>
      <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-mute">
        <span className="truncate">{metaParts.join(' · ')}</span>
        <button type="button" onClick={() => onOpenToc(group)} className="shrink-0 text-mute hover:text-ink transition-colors">
          {t('book.toc')}
        </button>
      </div>
      <div className="absolute top-2 right-2 rounded-lg bg-page opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
        {moreBtn('sm')}
      </div>
    </li>
  );
};

/** Encapsulates Home shelf EPUB import, TOC modal state, chapter open, and whole-book cascade delete. */
export function useHomeBooks(args: {
  allRecords: VideoRecord[];
  entries: ShelfEntry[]; // the whole library's shelf, not the filtered one: the TOC resolves its book here
  filter: LibraryFilter;
  setFilter: (f: LibraryFilter) => void;
  loadVideos: () => void;
  setVideos: React.Dispatch<React.SetStateAction<VideoRecord[] | null>>;
  setDeletingId: (id: string | null) => void;
  onResume: (record: VideoRecord, mode: LearningMode, practiceOnly?: boolean) => void | Promise<void>;
  epubAsked?: boolean;
  onEpubHandled?: () => void;
}) {
  const t = useT();
  const { allRecords, entries, filter, setFilter, loadVideos, setVideos, setDeletingId, onResume, epubAsked, onEpubHandled } = args;
  const [tocBookId, setTocBookId] = useState<string | null>(null);
  const tocBook = tocBookId ? entries.find((e): e is BookGroup => e.kind === 'book' && e.bookId === tocBookId) ?? null : null;

  const openChapter = useCallback((ch: VideoRecord) => {
    setTocBookId(null);
    const now = Date.now();
    VideoStorage.patchVideoRecord(ch.id, { lastPracticed: now }).catch(console.error);
    onResume({ ...ch, lastPracticed: now }, ch.learningMode ?? LearningMode.DICTATION);
  }, [onResume]);

  const handleImportEpub = useCallback(async (initialPath?: string) => {
    const res = await importEpubInteractive(initialPath);
    if (!res) return;
    loadVideos();
    if (filter !== 'all' && filter !== 'article') setFilter('all');
    openChapter(res.chapters[0]);
  }, [filter, loadVideos, openChapter, setFilter]);

  useEffect(() => {
    if (!epubAsked) return;
    onEpubHandled?.();
    handleImportEpub().catch(console.error);
  }, [epubAsked, onEpubHandled, handleImportEpub]);

  const handleDeleteBook = useCallback(async (group: BookGroup) => {
    setDeletingId(group.bookId);
    try {
      const res = await confirmAndDeleteBook(group, allRecords);
      if (!res) return;
      clearBookCoverCache(group.bookId);
      setTocBookId(id => (id === group.bookId ? null : id));
      const gone = new Set(res.deletedIds);
      setVideos(prev => (prev ? prev.filter(x => !gone.has(x.id)) : prev));
      if (res.failedIds.length > 0) dialog.alert(t('home.deleteFailTitle'), t('home.deleteFailBody'));
    } finally {
      setDeletingId(null);
    }
  }, [allRecords, setDeletingId, setVideos, t]);

  return { tocBook, openToc: (g: BookGroup) => setTocBookId(g.bookId), closeToc: () => setTocBookId(null), openChapter, handleImportEpub, handleDeleteBook };
}

export default BookCard;
