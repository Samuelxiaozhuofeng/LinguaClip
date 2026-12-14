// 读字幕顶栏「Aa 阅读」弹出面板：字号三档、显示中文、标出查过的词、词组标注、查词时放这句、假名、跳到第 n 段（docs/reader.md）。
import React, { useEffect, useRef } from 'react';
import { Seg } from '../components/ui';
import type { ReaderSize, ReaderWidth } from '../utils/storage';
import { useT } from '../utils/i18n';

// Text size of the reader's paragraphs: about 20 / 23 / 26px, line height about 1.6.
export const READER_FONT: Record<ReaderSize, string> = { s: 'text-[20px]', m: 'text-[23px]', l: 'text-[26px]' };

// Text column width: narrow ≈ 704px, medium ≈ 880px, wide ≈ 1080px (shrinks with the window; px-8 gutters stay inside the box).
export const READER_WIDTH: Record<ReaderWidth, string> = { n: 'max-w-[704px]', m: 'max-w-[880px]', w: 'max-w-[1080px]' };

type Toggle = { on: boolean; set: (on: boolean) => void } | null; // null: not offered here (no translations / phrases / picture / not Japanese)

export interface ReaderSettingsProps {
  open: boolean;
  onOpen: (open: boolean) => void;
  font: ReaderSize;
  onFont: (s: ReaderSize) => void;
  width: ReaderWidth;
  onWidth: (w: ReaderWidth) => void;
  trans: Toggle;
  looked: Toggle;
  phrases: Toggle;
  phraseNote?: React.ReactNode; // under it: the background cap stopped the phrases / they were not saved
  autoClip: Toggle;
  kana: Toggle;
  sections: number; // more than one: "go to section n"
  activeSection: number; // -1: all on one page (no section is "the" one)
  onSection: (i: number) => void;
}

const Switch: React.FC<{ label: string; t: NonNullable<Toggle> }> = ({ label, t }) => (
  <label className="h-9 px-1 flex items-center justify-between gap-4 text-[13.5px] text-ink cursor-pointer">
    <span>{label}</span>
    <button type="button" role="switch" aria-checked={t.on} aria-label={label}
      onClick={e => { t.set(!t.on); e.currentTarget.blur(); }}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${t.on ? 'bg-accent' : 'bg-line'}`}>
      <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${t.on ? 'translate-x-[18px]' : 'translate-x-[3px]'}`} />
    </button>
  </label>
);

const ReaderSettingsPanel: React.FC<ReaderSettingsProps> = ({
  open, onOpen, font, onFont, width, onWidth, trans, looked, phrases, phraseNote, autoClip, kana, sections, activeSection, onSection,
}) => {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) onOpen(false); };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open, onOpen]);

  return (
    <div ref={box} className="relative shrink-0">
      <button type="button" aria-haspopup="dialog" aria-expanded={open} title={t('reader.aaTitle')}
        onClick={e => { e.currentTarget.blur(); onOpen(!open); }}
        className={`press h-9 px-3 rounded-lg inline-flex items-center gap-1.5 text-[13.5px] text-ink hover:bg-shade ${open ? 'bg-shade' : ''}`}>
        <span className="font-serif text-[15px] leading-none">Aa</span>{t('reader.aa')}
      </button>
      {open && (
        <div role="dialog" aria-label={t('reader.aaTitle')} data-reader-aa
          className="absolute right-0 top-[calc(100%+6px)] z-50 w-[272px] p-3 rounded-xl bg-page border border-line shadow-lift flex flex-col gap-1 fade-in">
          <div className="h-9 px-1 flex items-center justify-between gap-3 text-[13.5px] text-ink">
            <span>{t('reader.fontSize')}</span>
            <Seg<ReaderSize> size="sm" value={font} onChange={onFont}
              options={(['s', 'm', 'l'] as const).map(v => ({ value: v, label: t(`reader.size_${v}`) }))} />
          </div>
          <div className="h-9 px-1 flex items-center justify-between gap-3 text-[13.5px] text-ink">
            <span>{t('reader.colWidth')}</span>
            <Seg<ReaderWidth> size="sm" value={width} onChange={onWidth}
              options={(['n', 'm', 'w'] as const).map(v => ({ value: v, label: t(`reader.width_${v}`) }))} />
          </div>
          {trans && <Switch label={t('reader.showTrans')} t={trans} />}
          {looked && <Switch label={t('reader.lookedMarks')} t={looked} />}
          {phrases && <Switch label={t('reader.phraseMarks')} t={phrases} />}
          {phraseNote}
          {autoClip && <Switch label={t('reader.autoClip')} t={autoClip} />}
          {kana && <Switch label={t('reader.kana')} t={kana} />}
          {sections > 1 && (
            <div className="mt-1 pt-2 border-t border-line flex flex-col gap-1.5 px-1">
              <span className="text-xs text-mute">{t('reader.jumpSection')}</span>
              <div className="flex flex-wrap gap-1">
                {Array.from({ length: sections }, (_, i) => (
                  <button key={i} type="button" aria-current={i === activeSection || undefined}
                    onClick={e => { e.currentTarget.blur(); onSection(i); onOpen(false); }}
                    className={`h-7 px-2.5 rounded-md text-xs transition-colors ${i === activeSection ? 'bg-ink text-inverse' : 'bg-shade text-ink hover:bg-line'}`}>
                    {t('reader.sectionN', { n: i + 1 })}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ReaderSettingsPanel;
