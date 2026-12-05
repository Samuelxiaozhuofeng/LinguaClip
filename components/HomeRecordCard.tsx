// 首页「大封面」样式的单条素材（视频 / 音频 / 播客 / 文章）：主推大封面卡与下方封面墙小卡。
import React from 'react';
import { Play } from 'lucide-react';
import type { VideoRecord } from '../types';
import { isAudioRecord } from '../utils/desktop';
import { isImage, mediaKindOf } from '../utils/mediaKind';
import { podcastRate } from '@pro';
import VideoCover from './VideoCover';

interface Props {
  v: VideoRecord;
  lead?: boolean;
  where: { text: string; pct: number } | null; // null while importing
  label: string; // "continue dictation" / "finished" / the way's name
  openLabel?: string;
  prepLine: React.ReactNode;
  ticks?: React.ReactNode; // lead only: the line ticks / progress line
  more: React.ReactNode;
  jobLabel?: string; // importing: stage text over the cover
  jobFooter?: React.ReactNode; // importing: error + retry, or the progress line
  onOpen: () => void;
}

const HomeRecordCard: React.FC<Props> = ({ v, lead, where: w, label, openLabel, prepLine, ticks, more, jobLabel, jobFooter, onOpen }) => {
  const kicker = v.podcast ? [v.podcast.show, podcastRate(v)].filter(Boolean).join(' · ') : '';
  const pic = isImage(v);
  const pending = !!v.importJob || (pic && !v.picture?.image && !!v.picture?.gen);
  const cover = (className?: string, children?: React.ReactNode) => (
    <VideoCover path={v.videoPath} audio={isAudioRecord(v)} article={mediaKindOf(v) === 'article'} isPicture={pic} picture={v.picture?.image} image={v.podcast?.image} className={className}>{children}</VideoCover>
  );
  const metaText = <>{w?.text && `${w.text} · `}{label}{prepLine}</>;

  if (lead) {
    return (
      <section className="relative">
        <button type="button" onClick={onOpen} className="block w-full" aria-label={openLabel}>
          {cover('h-[min(52vh,440px)] rounded-[20px]')}
        </button>
        <div className="absolute left-6 right-6 bottom-6 flex items-center gap-5 p-4 pl-5 bg-page rounded-2xl shadow-card">
          <button type="button" onClick={onOpen} title={openLabel} aria-label={openLabel}
            className="press shrink-0 w-[52px] h-[52px] rounded-full bg-accent text-white flex items-center justify-center">
            <Play size={20} fill="currentColor" className="ml-1" />
          </button>
          <div className="min-w-0 flex-1">
            {kicker && <p className="mb-0.5 text-xs text-mute truncate">{kicker}</p>}
            <p className="text-xl font-semibold leading-snug truncate" title={v.displayName}>{v.displayName}</p>
            <div className="mt-2 flex items-center gap-3 text-[13px] text-mute min-w-0">
              {ticks}
              <span className="truncate">{metaText}</span>
            </div>
            {jobFooter}
          </div>
          {more}
        </div>
      </section>
    );
  }

  return (
    <li className="group relative min-w-0 focus-within:z-10 hover:z-10">
      <button type="button" disabled={pending} onClick={onOpen} className="block w-full text-left disabled:cursor-default">
        {cover(pending ? 'opacity-60 grayscale-[0.35]' : undefined, <>
          {jobLabel && <span className="absolute inset-x-0 bottom-0 px-3 py-2 text-xs text-white bg-black/60">{jobLabel}</span>}
          {w && !pending && <span className="absolute left-2.5 right-2.5 bottom-2 h-[3px] rounded-full bg-white/50"><span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(100, Math.max(0, w.pct))}%` }} /></span>}
        </>)}
        {kicker && <p className="mt-2.5 -mb-2 text-xs text-mute truncate">{kicker}</p>}
        <p className={`mt-2.5 text-[13px] font-medium leading-snug truncate ${pending ? 'text-mute' : ''}`} title={v.displayName}>{v.displayName}</p>
      </button>
      {v.importJob ? jobFooter : jobFooter ? <>{jobFooter}</> : <p className="mt-0.5 text-xs text-mute truncate">{metaText}</p>}
      <div className="absolute top-2 right-2 rounded-lg bg-page opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">{more}</div>
    </li>
  );
};

export default HomeRecordCard;
