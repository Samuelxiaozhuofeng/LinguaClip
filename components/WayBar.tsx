import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Check } from 'lucide-react';
import type { VideoRecord } from '../types';
import { isAudioRecord } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { isTextOnly } from '../utils/mediaKind';
import { watchKindIsSegment } from '../utils/segmentWatch';
import { formatCombo, useShortcuts } from '../utils/shortcuts';
import { StudyWay, WAY_SHORTCUT, wayForKey, waysForRecord, type WaySelectOpts } from '../utils/studyWays';

export interface WayBarProps {
  current: StudyWay;
  record: Partial<Pick<VideoRecord, 'id' | 'mediaKind'>> & Pick<VideoRecord, 'podcast' | 'videoPath' | 'videoFileName'>;
  hasReader: boolean;
  hasListen: boolean;
  // cinema = floating pill over Watch/Studio video, light = Reader top bar, compact = ListenPage/Reader dropdown capsule
  variant: 'cinema' | 'light' | 'compact';
  segment?: boolean; // when current === 'watch', live segment-watch state of WatchPage
  disabled?: boolean; // e.g. recording Anki clip
  blocked?: boolean;  // true while a modal/summary/drill owns keyboard input (disables ⌘1–⌘4)
  title?: string;     // compact only: the trigger shows this (the reader's centred episode title) instead of the way's name
  onSelect: (way: StudyWay, opts?: WaySelectOpts) => void;
}

// Shared in-place study-way switcher mounted in the top bar of all four practice views
// (docs/watch.md「页内切换练法」 & docs/segment-watch.md「入口」). Also listens for ⌘1–⌘4 when not disabled/blocked.
const WayBar: React.FC<WayBarProps> = ({
  current, record, hasReader, hasListen, variant, segment, disabled = false, blocked = false, title, onSelect,
}) => {
  const t = useT();
  const combos = useShortcuts();
  const [open, setOpen] = useState(false);
  const [watchMenuOpen, setWatchMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const watchWrapRef = useRef<HTMLDivElement>(null);
  const ways = waysForRecord(record, hasReader);
  const isAudio = isAudioRecord(record);
  const audioListen = hasListen && isAudio;
  const showSeg = !isAudio && !isTextOnly(record);
  const isSeg = showSeg && (current === 'watch' && segment !== undefined ? segment : watchKindIsSegment(record.id ?? ''));

  const labelOf = (w: StudyWay) =>
    w === 'read' ? t('way.read')
    : w === 'watch' ? t(audioListen ? 'way.listen' : isSeg ? 'way.segmentWatch' : 'way.watch')
    : w === 'blur' ? t('way.blur')
    : t('way.dict');

  const keyOf = (w: StudyWay) => formatCombo(combos[WAY_SHORTCUT[w]]);
  const titleOf = (w: StudyWay) => {
    const k = keyOf(w);
    return k ? `${labelOf(w)} (${k})` : labelOf(w);
  };

  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  useEffect(() => {
    if (disabled || blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.repeat) return;
      if (document.querySelector('[data-turn-drill]')) return; // 「轮到你说」is open over the page: no way switching
      const hit = wayForKey(e, record, hasReader);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setWatchMenuOpen(false);
      if (hit === 'watch' && showSeg) {
        if (current === 'watch') selectRef.current('watch', { segment: !isSeg, explicit: true });
        else selectRef.current('watch', { segment: isSeg });
        return;
      }
      if (hit !== current) selectRef.current(hit);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [disabled, blocked, current, record, hasReader, showSeg, isSeg]);

  useEffect(() => {
    if (!open && !watchMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (open && !wrapRef.current?.contains(target)) setOpen(false);
      if (watchMenuOpen && !watchWrapRef.current?.contains(target)) setWatchMenuOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        setWatchMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc, true);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onEsc, true); };
  }, [open, watchMenuOpen]);

  const watchMenuItem = (seg: boolean, active: boolean, showKey: boolean) => {
    const k = showKey ? keyOf('watch') : '';
    return (
      <button
        key={seg ? 'watch-seg' : 'watch-full'}
        type="button"
        role="menuitemradio"
        aria-checked={active}
        disabled={disabled}
        onClick={e => {
          e.currentTarget.blur();
          setOpen(false);
          setWatchMenuOpen(false);
          if (!active) onSelect('watch', { segment: seg, explicit: true });
        }}
        className={`h-9 px-2.5 rounded-lg text-[13px] flex items-center justify-between gap-3 text-left transition-colors ${
          active ? 'bg-shade text-ink font-medium' : 'text-ink hover:bg-shade/70'
        }`}
      >
        <span className="flex items-center gap-1.5">
          <span className="w-3.5 flex items-center justify-center">{active && <Check size={14} className="text-accent" />}</span>
          <span>{t(seg ? 'way.segmentWatch' : 'way.watch')}</span>
        </span>
        {k && <span className="text-[11px] text-mute tabular-nums">{k}</span>}
      </button>
    );
  };

  if (variant === 'compact') {
    return (
      <div ref={wrapRef} className={title !== undefined ? 'relative min-w-0' : 'relative shrink-0'}>
        <button
          type="button"
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('way.label')}
          title={title !== undefined ? title : titleOf(current)}
          onClick={e => { e.currentTarget.blur(); setOpen(o => !o); }}
          className={title !== undefined
            ? 'press h-9 max-w-full px-3 flex items-center gap-1.5 rounded-lg text-ink text-[14px] font-medium hover:bg-shade disabled:opacity-50 disabled:cursor-not-allowed'
            : 'press h-10 pl-3.5 pr-3 flex items-center gap-1.5 rounded-full bg-page border border-line text-ink text-[13px] font-medium hover:bg-shade disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap'}
        >
          <span className={title !== undefined ? 'truncate' : undefined}>{title !== undefined ? title : labelOf(current)}</span>
          <ChevronDown size={14} className={`shrink-0 text-mute transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
        {open && (
          <div role="menu" aria-label={t('way.label')}
            className={`absolute ${title !== undefined ? 'left-1/2 -translate-x-1/2' : 'left-0'} top-[calc(100%+6px)] z-50 min-w-[168px] p-1.5 rounded-xl bg-page border border-line shadow-lift flex flex-col gap-0.5`}>
            {ways.map(w => {
              if (w === 'watch' && showSeg) {
                return (
                  <React.Fragment key="watch-pair">
                    {watchMenuItem(false, current === 'watch' && !isSeg, !isSeg)}
                    {watchMenuItem(true, current === 'watch' && isSeg, isSeg)}
                  </React.Fragment>
                );
              }
              const active = w === current;
              const k = keyOf(w);
              return (
                <button
                  key={w}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  disabled={disabled}
                  onClick={e => { e.currentTarget.blur(); setOpen(false); if (!active) onSelect(w); }}
                  className={`h-9 px-2.5 rounded-lg text-[13px] flex items-center justify-between gap-3 text-left transition-colors ${
                    active ? 'bg-shade text-ink font-medium' : 'text-ink hover:bg-shade/70'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <span className="w-3.5 flex items-center justify-center">{active && <Check size={14} className="text-accent" />}</span>
                    <span>{labelOf(w)}</span>
                  </span>
                  {k && <span className="text-[11px] text-mute tabular-nums">{k}</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  const shell = variant === 'cinema'
    ? 'inline-flex items-center p-1 gap-0.5 rounded-full bg-page border border-line shadow-sm shrink-0'
    : 'inline-flex items-center p-[3px] gap-0.5 rounded-full bg-shade shrink-0';

  return (
    <div className={shell} role="tablist" aria-label={t('way.label')}>
      {ways.map(w => {
        const active = w === current;
        if (w === 'watch' && showSeg) {
          return (
            <div key={w} ref={watchWrapRef} className={`relative inline-flex items-center rounded-full transition-colors ${
              active ? 'bg-ink text-inverse' : 'text-mute hover:text-ink hover:bg-shade/70'
            }`}>
              <button
                type="button"
                role="tab"
                aria-selected={active}
                disabled={disabled}
                title={titleOf('watch')}
                onClick={e => {
                  e.currentTarget.blur();
                  setWatchMenuOpen(false);
                  if (!active) onSelect('watch', { segment: isSeg });
                }}
                className="press h-8 pl-3 pr-1 rounded-l-full text-[13px] font-medium whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {labelOf('watch')}
              </button>
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={watchMenuOpen}
                aria-label={t('way.watchMenu')}
                disabled={disabled}
                onClick={e => { e.currentTarget.blur(); setWatchMenuOpen(o => !o); }}
                className="press h-8 pl-0.5 pr-2 rounded-r-full inline-flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ChevronDown size={13} className={`transition-transform ${watchMenuOpen ? 'rotate-180' : ''}`} />
              </button>
              {watchMenuOpen && (
                <div role="menu" aria-label={t('way.watchMenu')}
                  className="absolute left-0 top-[calc(100%+8px)] z-50 min-w-[148px] p-1.5 rounded-xl bg-page border border-line shadow-lift flex flex-col gap-0.5">
                  {watchMenuItem(false, current === 'watch' && !isSeg, false)}
                  {watchMenuItem(true, current === 'watch' && isSeg, false)}
                </div>
              )}
            </div>
          );
        }
        return (
          <button
            key={w}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={disabled}
            title={titleOf(w)}
            onClick={e => { e.currentTarget.blur(); if (!active) onSelect(w); }}
            className={`press h-8 px-3 rounded-full text-[13px] font-medium whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              active
                ? 'bg-ink text-inverse'
                : 'text-mute hover:text-ink hover:bg-shade/70'
            }`}
          >
            {labelOf(w)}
          </button>
        );
      })}
    </div>
  );
};

export default WayBar;
