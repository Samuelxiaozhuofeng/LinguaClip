// 首页电子书的共用部件：封面（按需从本地 <ownDir>/covers/ 渲染，绝不存 base64）、「…」菜单，以及导入 / 目录 / 整本删除的 useHomeBooks。
import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Loader2, MoreHorizontal } from 'lucide-react';
import { LearningMode, type VideoRecord } from '../types';
import type { BookGroup, ShelfEntry } from '../utils/bookChapters';
import { resolveBookCoverSrc } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { confirmAndDeleteBook, importEpubInteractive } from '../utils/importEpub';
import type { LibraryFilter } from '../utils/storage';
import * as VideoStorage from '../utils/videoStorage';
import { dialog } from './Dialog';
import { Btn, Menu, type MenuItem } from './ui';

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

