// 电子书目录弹窗（直跳章节 + 整书级联删）以及阅读器内「上一章 / 目录 / 下一章」轻导航条。
import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Headphones, List, Loader2, Trash2, Volume2, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { groupBookshelf, type BookGroup } from '../utils/bookChapters';
import { useT } from '../utils/i18n';
import { linkChapterAudiobook } from '../utils/importEpub';
import { isTextOnly } from '../utils/mediaKind';
import { getReadPos } from '../utils/readLooked';
import { lineAt, parseSRT } from '../utils/srtParser';
import { getAllVideoRecords } from '../utils/videoStorage';
import { Btn, Stamp } from './ui';

interface BookTocModalProps {
  group: BookGroup;
  activeId?: string;
  vocabPcts?: Map<string, number>;
  deleting?: boolean;
  onSelect: (chapter: VideoRecord) => void;
  onDeleteBook?: (group: BookGroup) => void;
  onClose: () => void;
}

const BookTocModal: React.FC<BookTocModalProps> = ({
  group, activeId, vocabPcts, deleting, onSelect, onDeleteBook, onClose,
}) => {
  const t = useT();
  const currentId = activeId ?? group.activeChapter.id;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 fade-in"
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="card w-full max-w-xl max-h-[82vh] flex flex-col overflow-hidden" role="dialog" aria-modal="true" aria-label={group.title}>
        <div className="px-5 py-4 border-b border-line flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold leading-snug truncate">{group.title}</h2>
            <p className="mt-0.5 text-xs text-mute truncate">
              {[
                group.author,
                t('book.chaptersCount', { n: group.total }),
                group.avgVocabPct !== null ? t('vocab.knownPct', { n: group.avgVocabPct }) : null,
              ].filter(Boolean).join(' · ')}
            </p>
          </div>
          <Btn square size="sm" flat onClick={onClose} title={t('common.close')} aria-label={t('common.close')}>
            <X size={16} />
          </Btn>
        </div>

        <ul className="flex-1 overflow-y-auto p-2 space-y-1">
          {group.chapters.map((ch, idx) => {
            const isActive = ch.id === currentId;
            const hasAudio = !isTextOnly(ch) && !!ch.videoPath;
            const chNum = (ch.book?.index ?? idx) + 1;
            const readPos = getReadPos(ch.id);
            const readLine = readPos > 0 ? Math.max(1, lineAt(parseSRT(ch.subtitleText), readPos) + 1) : 0;
            const knownPct = vocabPcts?.get(ch.id);
            return (
              <li key={ch.id}>
                <button
                  type="button"
                  onClick={() => onSelect(ch)}
                  className={`w-full px-3 py-2.5 rounded-xl flex items-center gap-3 text-left transition-colors ${
                    isActive ? 'bg-accent-soft text-ink' : 'hover:bg-shade text-ink'
                  }`}
                >
                  <span className={`w-7 shrink-0 text-xs tabular-nums text-right ${isActive ? 'text-accent font-semibold' : 'text-mute'}`}>
                    {chNum}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium leading-snug truncate">{ch.displayName}</p>
                    <p className="mt-0.5 text-xs text-mute truncate">
                      {[
                        t('book.chapterLines', { n: ch.totalSubtitles }),
                        ch.completionRate >= 100 ? t('home.finished') : readLine > 0 ? t('home.readLineAt', { n: readLine }) : null,
                        knownPct !== undefined ? t('vocab.knownPct', { n: knownPct }) : null,
                      ].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <div className="shrink-0 flex items-center gap-1.5">
                    {hasAudio && (
                      <Stamp tone="shade" className="!px-1.5">
                        <Volume2 size={11} /> {t('book.hasAudio')}
                      </Stamp>
                    )}
                    {isActive && <Stamp tone="accent-soft">{t('book.currentTag')}</Stamp>}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>

        <div className="px-5 py-3 border-t border-line flex items-center justify-between gap-3">
          {onDeleteBook ? (
            <button
              type="button"
              disabled={deleting}
              onClick={() => onDeleteBook(group)}
              className="inline-flex items-center gap-1.5 text-xs text-mute hover:text-accent transition-colors disabled:opacity-40"
            >
              <Trash2 size={14} /> {t('book.deleteWhole')}
            </button>
          ) : <span />}
          <Btn size="sm" onClick={onClose}>{t('common.close')}</Btn>
        </div>
      </div>
    </div>
  );
};

/** Load sibling chapters for a book chapter inside ReaderPage (for prev/next chapter flipping & TOC). */
export function useBookChapters(record: VideoRecord): {
  bookGroup: BookGroup | null;
  prevChapter: VideoRecord | null;
  nextChapter: VideoRecord | null;
} {
  const bookId = record.book?.id;
  const [group, setGroup] = useState<BookGroup | null>(null);

  useEffect(() => {
    if (!bookId) { setGroup(null); return; }
    let live = true;
    getAllVideoRecords()
      .then(all => {
        if (!live) return;
        const siblings = all.filter(r => r.book?.id === bookId);
        const entry = groupBookshelf(siblings).find(e => e.kind === 'book');
        setGroup(entry?.kind === 'book' ? entry : null);
      })
      .catch(() => { if (live) setGroup(null); });
    return () => { live = false; };
  }, [bookId, record.id]);

  if (!group) return { bookGroup: null, prevChapter: null, nextChapter: null };
  const pos = group.chapters.findIndex(c => c.id === record.id);
  return {
    bookGroup: group,
    prevChapter: pos > 0 ? group.chapters[pos - 1] : null,
    nextChapter: pos >= 0 && pos < group.chapters.length - 1 ? group.chapters[pos + 1] : null,
  };
}

/** Quiet bottom chapter navigation bar inside ReaderPage when reading an EPUB book chapter. */
export const BookChapterBar: React.FC<{
  group: BookGroup;
  currentId: string;
  prevChapter: VideoRecord | null;
  nextChapter: VideoRecord | null;
  onOpenChapter: (chapter: VideoRecord) => void;
  onOpenToc: () => void;
}> = ({ group, currentId, prevChapter, nextChapter, onOpenChapter, onOpenToc }) => {
  const t = useT();
  const idx = Math.max(0, group.chapters.findIndex(c => c.id === currentId));
  const curNum = (group.chapters[idx]?.book?.index ?? idx) + 1;

  return (
    <nav className="mx-3 mt-6 mb-2 p-4 card !shadow-none flex items-center justify-between gap-3">
      <Btn size="sm" disabled={!prevChapter} onClick={() => prevChapter && onOpenChapter(prevChapter)}>
        <ChevronLeft size={15} /> {t('book.prevChapter')}
      </Btn>
      <button type="button" onClick={onOpenToc} className="inline-flex items-center gap-1.5 text-xs text-mute hover:text-ink transition-colors tabular-nums">
        <List size={14} /> {t('book.chapterProgress', { current: curNum, total: group.total })}
      </button>
      <Btn size="sm" tone={nextChapter ? 'accent' : 'white'} disabled={!nextChapter} onClick={() => nextChapter && onOpenChapter(nextChapter)}>
        {t('book.nextChapter')} <ChevronRight size={15} />
      </Btn>
    </nav>
  );
};

/** Compact top-bar book chapter navigation (prev / TOC / next) + optional audiobook linking action. */
export const BookHeaderControls: React.FC<{
  record: VideoRecord;
  group: BookGroup | null;
  prevChapter: VideoRecord | null;
  nextChapter: VideoRecord | null;
  onOpenChapter: (chapter: VideoRecord) => void;
  onOpenToc: () => void;
  onStatus: (msg: { kind: 'ok' | 'err'; text: string } | null) => void;
}> = ({ record, group, prevChapter, nextChapter, onOpenChapter, onOpenToc, onStatus }) => {
  const t = useT();
  const [audioBusy, setAudioBusy] = useState(false);

  const linkAudio = async () => {
    if (audioBusy) return;
    setAudioBusy(true);
    onStatus(null);
    try {
      const res = await linkChapterAudiobook(record);
      if (!res) return;
      const pct = res.totalBookWords > 0 ? Math.round((res.matchedWords / res.totalBookWords) * 100) : 0;
      if (!res.aligned) {
        onStatus({
          kind: 'err',
          text: res.reason === 'lowMatch' ? t('book.audiobookLowMatch', { pct }) : t('book.audiobookLinkedNoTimes'),
        });
        return;
      }
      onStatus({ kind: 'ok', text: t('book.audiobookAligned', { pct }) });
    } catch (err) {
      onStatus({ kind: 'err', text: t('book.audiobookFailed', { detail: err instanceof Error ? err.message : String(err) }) });
    } finally {
      setAudioBusy(false);
    }
  };

  if (!record.book) return null;
  return (
    <>
      {group && (
        <span className="inline-flex items-center gap-1">
          <Btn square size="sm" tone="white" disabled={!prevChapter} title={t('book.prevChapter')} aria-label={t('book.prevChapter')}
            onClick={() => prevChapter && onOpenChapter(prevChapter)}><ChevronLeft size={14} /></Btn>
          <Btn size="sm" tone="white" onClick={onOpenToc}><List size={14} /> {t('book.toc')}</Btn>
          <Btn square size="sm" tone="white" disabled={!nextChapter} title={t('book.nextChapter')} aria-label={t('book.nextChapter')}
            onClick={() => nextChapter && onOpenChapter(nextChapter)}><ChevronRight size={14} /></Btn>
        </span>
      )}
      <Btn size="sm" tone="white" disabled={audioBusy} onClick={() => { linkAudio().catch(console.error); }}>
        {audioBusy ? <Loader2 size={14} className="animate-spin" /> : <Headphones size={14} />}
        {t(audioBusy ? 'book.linkingAudio' : 'book.linkAudiobook')}
      </Btn>
    </>
  );
};

export default BookTocModal;
