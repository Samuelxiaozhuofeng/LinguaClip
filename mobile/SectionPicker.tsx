// Bottom-sheet section picker for mobile intensive listening (docs/android.md「精听进度条与选段」):
// lists each section with its number, start time, opening words, and completion checkmark.
import React, { useEffect, useRef } from 'react';
import type { VideoSection } from '../types';
import { sectionStart } from '../utils/sections';
import { useT } from '../utils/i18n';
import { useBackClose } from './backClose';
import { formatTimelineTime, isSectionHeard, sectionPreview } from './listenTimeline';

export interface SectionPickerProps {
  sections: VideoSection[];
  currentSec: number;
  doneSections: ReadonlySet<number>;
  episodeDone: boolean;
  onSelect: (index: number) => void;
  onClose: () => void;
}

export const SectionPicker: React.FC<SectionPickerProps> = ({
  sections,
  currentSec,
  doneSections,
  episodeDone,
  onSelect,
  onClose,
}) => {
  const t = useT();
  useBackClose(true, onClose);
  const activeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  return (
    <div
      className="fixed inset-0 z-30 flex flex-col justify-end"
      role="dialog"
      aria-label={t('listen.sectionsTitle')}
      data-testid="section-picker"
    >
      <button
        type="button"
        aria-label={t('m.close')}
        className="absolute inset-0 bg-black/30"
        onClick={onClose}
      />
      <div className="relative max-h-[78vh] supports-[height:1dvh]:max-h-[78dvh] bg-page rounded-t-[22px] shadow-lift flex flex-col pb-[max(20px,env(safe-area-inset-bottom))]">
        <div className="px-5 pt-4 pb-3 flex items-center justify-between border-b border-shade shrink-0">
          <h2 className="text-[17px] font-semibold">{t('listen.sectionsTitle')}</h2>
          <button
            type="button"
            aria-label={t('m.close')}
            onClick={onClose}
            className="w-10 h-10 -mr-2 flex items-center justify-center rounded-full text-xl text-mute active:bg-shade"
          >
            ×
          </button>
        </div>
        <div className="overflow-y-auto px-3 py-2 flex flex-col gap-1">
          {sections.map((s, i) => {
            const active = i === currentSec;
            const heard = isSectionHeard(sections, i, { doneSections, episodeDone });
            const preview = sectionPreview(s);
            const startStr = formatTimelineTime(sectionStart(s));
            return (
              <button
                key={s.id}
                ref={active ? activeRef : undefined}
                type="button"
                data-testid={`section-picker-item-${i}`}
                data-heard={heard ? 'true' : undefined}
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelect(i)}
                className={`w-full min-h-[56px] px-3 py-2.5 rounded-xl text-left flex items-center gap-3 ${
                  active ? 'bg-accent-soft' : 'active:bg-shade'
                }`}
              >
                <div className="flex-1 min-w-0 flex flex-col gap-0.5">
                  <div className="flex items-baseline gap-2">
                    <span className={`text-[15px] ${active ? 'font-semibold text-accent' : 'font-medium text-ink'}`}>
                      {t('listen.sectionNum', { n: i + 1 })}
                    </span>
                    <span className="text-xs text-mute tabular-nums">{startStr}</span>
                  </div>
                  {preview && (
                    <p className="text-[13px] text-mute truncate">{preview}</p>
                  )}
                </div>
                {heard && (
                  <span
                    className="shrink-0 text-accent font-semibold text-base"
                    aria-label={t('listen.sectionHeard')}
                  >
                    ✓
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
