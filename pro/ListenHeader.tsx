// 精听页顶栏：返回、换练法、三步进度或「盲听 / 看字幕」切换、听懂程度、第几段、自由听时的「这段听完了」（pro/ListenPage.tsx）。
import React from 'react';
import { ArrowLeft } from 'lucide-react';
import type { VideoRecord } from '../types';
import { Btn, Seg } from '../components/ui';
import type { WatchSubs } from '../utils/storage';
import { IS_WINDOWS } from '../utils/platform';
import { useT, type DictKey } from '../utils/i18n';
import { StepBar, rateText } from './ListenCoach';
import type { recordRate } from './listenLevel';

export const LISTEN_MODES: WatchSubs[] = ['hide', 'show'];

const ListenHeader: React.FC<{
  record: VideoRecord; onExit: () => void; way: React.ReactNode;
  passes: boolean; step: number; onStep: (n: number) => void; onHelp: () => void; // the steps
  mode: WatchSubs; onMode: (m: WatchSubs) => void; // free listening: blind / text
  rate: ReturnType<typeof recordRate>; sec: number; total: number; onDone: () => void;
}> = ({ record, onExit, way, passes, step, onStep, onHelp, mode, onMode, rate, sec, total, onDone }) => {
  const t = useT();
  return (
    <header className={`h-16 shrink-0 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-6 flex items-center gap-3 bg-page border-b border-line`} data-tauri-drag-region>
      <button type="button" onClick={onExit} className="press h-10 pl-3 pr-4 flex items-center gap-1.5 min-w-0 max-w-[26%] rounded-full bg-page border border-line text-ink text-[13px] hover:bg-shade">
        <ArrowLeft size={16} className="shrink-0" /><span className="truncate">{record.podcast ? `${record.podcast.show} · ${record.displayName}` : record.displayName}</span>
      </button>
      {way}
      <div className="flex-1 flex justify-center">
        {passes ? <StepBar step={step} onStep={onStep} onHelp={onHelp} />
          : <Seg<WatchSubs> size="sm" value={mode} onChange={onMode} options={LISTEN_MODES.map(m => ({ value: m, label: t(`listen.mode_${m}` as DictKey), title: t('listen.modeKey') }))} />}
      </div>
      {rate && <span className="text-[13px] text-mute whitespace-nowrap" title={t('listen.rateTitle')}>{rateText(rate, t)}</span>}
      {total > 1 && <span className="text-[13px] text-mute whitespace-nowrap">{t('listen.sectionOf', { n: sec + 1, total })}</span>}
      {!passes && <Btn tone="ink" onClick={onDone}>{t('listen.done')}</Btn>}
    </header>
  );
};

export default ListenHeader;
