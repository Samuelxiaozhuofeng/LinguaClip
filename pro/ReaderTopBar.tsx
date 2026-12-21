// 读字幕顶栏：左「‹ 返回」（离开回入口；切看剧走标题下拉 / ⌘1–4）、中间标题（点开换练法）、右侧书籍章节 / 生成朗读 /「Aa 阅读」/「完成」。
import React from 'react';
import { ChevronLeft } from 'lucide-react';
import WayBar from '../components/WayBar';
import type { StudyWay, WaySelectOpts } from '../utils/studyWays';
import type { VideoRecord } from '../types';
import { IS_WINDOWS } from '../utils/platform';
import { useT } from '../utils/i18n';

export interface ReaderTopBarProps {
  record: VideoRecord;
  hasListen: boolean;
  ways?: (way: StudyWay, opts?: WaySelectOpts) => void; // the title's drop-down (none: a plain title)
  blocked: boolean; // a card / summary / modal owns the keys: ⌘1–4 off
  onBack: () => void;
  onDone: () => void;
  right: React.ReactNode; // book chapter controls, "make audio", the「Aa 阅读」panel
}

const ReaderTopBar: React.FC<ReaderTopBarProps> = ({ record, hasListen, ways, blocked, onBack, onDone, right }) => {
  const t = useT();
  return (
    <header className={`h-14 shrink-0 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-5 grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-3 bg-paper border-b border-line`} data-tauri-drag-region>
      <div className="min-w-0 flex">
        <button type="button" onClick={onBack}
          className="press h-9 pl-1.5 pr-3 rounded-lg inline-flex items-center gap-0.5 text-[13.5px] text-ink hover:bg-shade whitespace-nowrap">
          <ChevronLeft size={17} />{t('reader.back')}
        </button>
      </div>
      <div className="min-w-0 flex justify-center">
        {ways
          ? <WayBar current="read" record={record} hasReader hasListen={hasListen} variant="compact" title={record.displayName} blocked={blocked} onSelect={ways} />
          : <span className="truncate text-[14px] font-medium text-ink" title={record.displayName}>{record.displayName}</span>}
      </div>
      <div className="min-w-0 flex items-center justify-end gap-1.5">
        {right}
        <button type="button" onClick={onDone}
          className="press h-9 px-3 rounded-lg text-[13.5px] text-mute hover:text-ink hover:bg-shade whitespace-nowrap">
          {t('reader.finish')}
        </button>
      </div>
    </header>
  );
};

export default ReaderTopBar;
