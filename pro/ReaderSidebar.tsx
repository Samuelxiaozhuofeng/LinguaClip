// 阅读器右侧栏：视频小窗播放器、本集查过的词标签列表与本集词组卡片。
import React from 'react';
import { Pause, Play, RotateCcw, X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Seg } from '../components/ui';
import { useT } from '../utils/i18n';
import type { ReaderSize } from '../utils/storage';
import { PhraseCard, type usePhrases } from './ReaderPhrases';
import type { ReaderClip } from './useReaderClip';

const ReaderSidebar: React.FC<{
  asideW: string;
  hasMedia: boolean;
  clip: ReaderClip | null;
  paused: boolean;
  done: boolean;
  status: string;
  size: ReaderSize;
  video: (className?: string) => React.ReactNode;
  onClosePlayer: () => void;
  onSizeChange: (size: ReaderSize) => void;
  onTogglePause: () => void;
  onPlayOn: (line: Subtitle) => void;
  lookedList: string[];
  onAgain: (word: string) => void;
  record: VideoRecord;
  phrases: ReturnType<typeof usePhrases>;
  onJump: (line: Subtitle) => void;
}> = ({
  asideW, hasMedia, clip, paused, done, status, size, video,
  onClosePlayer, onSizeChange, onTogglePause, onPlayOn,
  lookedList, onAgain, record, phrases, onJump,
}) => {
  const t = useT();
  return (
    <aside style={{ width: asideW }} className="shrink-0 py-5 pl-7 border-l border-line flex flex-col gap-4 min-h-0">
      {hasMedia && (
        <div className={`card !shadow-none overflow-hidden shrink-0 ${clip?.view ? '' : 'hidden'}`}>
          <div className="relative aspect-video max-h-[calc(100vh-200px)] bg-ink dark:bg-inverse">
            {video('absolute inset-0 w-full h-full object-contain')}
            <button type="button" onClick={onClosePlayer} title={t('reader.closePlayer')} aria-label={t('reader.closePlayer')}
              className="absolute top-2 right-2 w-8 h-8 rounded-lg bg-black/45 text-white inline-flex items-center justify-center hover:bg-black/70"><X size={16} /></button>
          </div>
          <div className="px-3.5 py-3 flex items-center gap-2">
            <span className="flex-1 min-w-0 text-xs text-mute truncate">{status}</span>
            <Seg<ReaderSize> size="sm" value={size} onChange={onSizeChange}
              options={(['s', 'm', 'l'] as const).map(v => ({ value: v, label: t(`reader.size_${v}`), title: t('reader.sizeTitle') }))} />
            <Btn size="sm" square onClick={onTogglePause} title={t(done || paused ? 'reader.resume' : 'reader.pause')} aria-label={t(done || paused ? 'reader.resume' : 'reader.pause')}>
              {done ? <RotateCcw size={14} /> : paused ? <Play size={14} /> : <Pause size={14} />}
            </Btn>
            {clip?.kind === 'line' && <Btn size="sm" tone="accent-soft" onClick={() => onPlayOn(clip.line!)}>{t('reader.playOn')}</Btn>}
          </div>
        </div>
      )}

      <div className="card !shadow-none p-4 shrink-0 max-h-[40%] flex flex-col">
        <div className="flex items-baseline justify-between">
          <span className="text-sm font-semibold">{t('reader.lookedHead')}</span>
          <span className="text-xs text-mute">{lookedList.length}</span>
        </div>
        {lookedList.length === 0
          ? <p className="mt-2 text-[13px] text-mute leading-relaxed">{t('reader.lookedEmpty')}</p>
          : (
            <ul className="mt-2.5 flex flex-wrap gap-2 overflow-y-auto min-h-0">
              {[...lookedList].reverse().map(w => (
                <li key={w}>
                  <button type="button" onClick={() => onAgain(w)} className="px-3 py-1.5 rounded-full bg-shade text-[14px] font-medium hover:text-accent">{w}</button>
                </li>
              ))}
            </ul>
          )}
      </div>
      <PhraseCard record={record} phrases={phrases} onJump={onJump} />
    </aside>
  );
};

export default ReaderSidebar;
