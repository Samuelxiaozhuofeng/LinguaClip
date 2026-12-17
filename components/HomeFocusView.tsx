// 学习页首页（docs/stats.md「桌面学习页」）：顶上学习语言范围 + 「素材库」；一张大封面一键续学和直达按钮；
// 「最近也在学」两条（点标题换主卡，行尾动作直达），「按练法找」按需展开 最近 / 看剧 / 回听 / 读字幕；
// 导入中 / 失败的条目单列看进度与重试；底部「我的标记」「已归档」直达素材库对应范围。
import React from 'react';
import { ChevronDown, ChevronRight, Library } from 'lucide-react';
import { useT } from '../utils/i18n';
import { Btn, Seg } from './ui';
import type { HomeLayoutProps } from './HomeLayoutParts';
import type { UnifiedShelfEntry } from './HomeShelfHelpers';
import ShelfList, { type RowAct } from './HomeShelfList';
import HomeCover from './HomeCover';
import type { ShelfActBtn } from './useHomeShelf';
import type { HomeWay, LibScope } from './homeNav';

const WAYS: HomeWay[] = ['recent', 'watch', 'replay', 'read'];

const HomeFocusView: React.FC<{
  lead: UnifiedShelfEntry | undefined;
  leadActs: ShelfActBtn[];
  leadNote?: string;
  rows: UnifiedShelfEntry[]; // already narrowed to the open way and cut to length
  way: HomeWay;
  picker: boolean;
  onWay: (way: HomeWay) => void;
  onPicker: (open: boolean) => void;
  rowAct: (e: UnifiedShelfEntry) => RowAct | null;
  onTitle: (e: UnifiedShelfEntry) => { run: () => void; title: string } | null;
  rowTags: (e: UnifiedShelfEntry) => string | null;
  pending: UnifiedShelfEntry[]; // importing / failed / picture still generating: never the lead
  langSeg: React.ReactNode;
  markTotal: number;
  archived: number;
  props: HomeLayoutProps;
  onOpenLibrary: (scope: LibScope) => void;
  extraLink?: React.ReactNode; // the YouTube playlists entry (docs/youtube.md「播放清单」)
}> = ({ lead, leadActs, leadNote, rows, way, picker, onWay, onPicker, rowAct, onTitle, rowTags, pending, langSeg, markTotal, archived, props, onOpenLibrary, extraLink }) => {
  const t = useT();
  const open = picker || way !== 'recent';
  return (
    <div className="max-w-[1000px] mx-auto pt-1" data-home-focus="">
      <div className="mb-4 flex items-center gap-3 min-h-9">
        <div className="flex-1 min-w-0">{langSeg}</div>
        <Btn size="sm" flat onClick={() => onOpenLibrary('all')} data-open-library=""><Library size={15} /> {t('shelf.library')}</Btn>
      </div>

      {lead ? <HomeCover entry={lead} acts={leadActs} note={leadNote} props={props} /> : (
        <div className="rounded-2xl bg-page border border-line shadow-card py-12 flex flex-col items-center gap-4 text-center">
          <p className="text-[15px] text-mute">{t('shelf.empty')}</p>
          <Btn size="sm" onClick={() => onOpenLibrary('all')}>{t('shelf.openLibrary')}</Btn>
        </div>
      )}

      {pending.length > 0 && (
        <div className="mt-5"><ShelfList entries={pending} props={props} label={t('home.focusPreparing')} /></div>
      )}

      {lead && (
        <section className="mt-7" aria-label={t('shelf.recent')}>
          <div className="mb-2 flex items-center gap-3 min-h-9">
            {open ? (
              <>
                <Seg<HomeWay> size="sm" value={way} onChange={onWay} options={WAYS.map(w => ({ value: w, label: t(`shelf.way_${w}`) }))} />
                <button type="button" onClick={() => { onWay('recent'); onPicker(false); }} className="ml-auto text-[13px] text-mute hover:text-ink">{t('shelf.collapse')}</button>
              </>
            ) : (
              <>
                <h2 className="text-[17px] font-semibold text-ink">{t('shelf.recent')}</h2>
                <button type="button" data-way-picker="" onClick={() => onPicker(true)} className="ml-auto inline-flex items-center gap-1 text-[13px] text-mute hover:text-ink">
                  {t('shelf.byWay')}<ChevronDown size={14} />
                </button>
              </>
            )}
          </div>
          {rows.length > 0
            ? <ShelfList entries={rows} props={props} label={t('shelf.recent')} act={rowAct} onTitle={onTitle} tags={rowTags} />
            : (
              <p className="py-5 text-sm text-mute flex flex-wrap items-center gap-2">
                {t(way === 'recent' ? 'shelf.noneRecent' : 'shelf.noneWay')}
                <button type="button" onClick={() => onOpenLibrary('all')} className="text-ink hover:underline underline-offset-4">{t('shelf.openLibrary')} ›</button>
              </p>
            )}
        </section>
      )}

      <div className="mt-6 pt-4 border-t border-line flex flex-wrap items-center gap-2 text-sm">
        <button type="button" data-my-marks="" onClick={() => onOpenLibrary('marks')} className="press h-9 px-3 rounded-full text-ink hover:bg-shade">
          {t('shelf.myMarks', { n: markTotal })}
        </button>
        {extraLink}
        <button type="button" data-archived-link="" onClick={() => onOpenLibrary('arch')} className="press ml-auto h-9 pl-3 pr-2 rounded-full text-ink hover:bg-shade inline-flex items-center gap-1">
          {t('shelf.archived', { n: archived })}<ChevronRight size={15} className="text-mute" />
        </button>
      </div>
    </div>
  );
};

export default HomeFocusView;
