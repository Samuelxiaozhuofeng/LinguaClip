// 看剧底栏的「更多」分层菜单与只在循环开启时出现的遍数选择。
import React, { useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal } from 'lucide-react';
import { Btn, Menu, type MenuItem, Seg } from './ui';
import { useT } from '../utils/i18n';
import { LOOP_TIMES, type LoopTimes, setLoopTimes } from '../utils/loop';
import { SPEEDS } from '../utils/speedPref';
import type { WatchPrefs, WatchSubs } from '../utils/storage';

const SUBS: WatchSubs[] = ['show', 'blur', 'hide'];
const row = 'w-full min-h-9 px-2.5 rounded-lg flex items-center gap-2.5 text-sm text-ink text-left hover:bg-shade';

type Pane = 'tools' | 'display' | 'keys';
export type WatchMenuProps = {
  prefs: WatchPrefs;
  setPrefs: (patch: Partial<WatchPrefs>) => void;
  toggleAutoPause: () => void;
  toggleBilingual: () => void;
  speed: number;
  setSpeed: (s: number) => void;
  ankiReady: boolean;
  ankiIdle: boolean;
  hasTarget: boolean;
  toAnki: () => void;
  onAskTutor?: () => void;
  onSnap?: () => void;
  phrases: { available: boolean; on: boolean; set: (on: boolean) => void };
  maskItems: MenuItem[];
  keyOf: (id: string) => string;
  legend: [string, string][];
  onFinish?: () => void; // 「看完了」：主动结束这集的续看（docs/stats.md）
};

function SwitchRow({ label, checked, toggle, shortcut, hint }: {
  label: string; checked: boolean; toggle: () => void; shortcut?: string; hint?: string;
}) {
  return (
    <button type="button" role="switch" aria-label={label} aria-checked={checked} className={row}
      onClick={e => { e.currentTarget.blur(); toggle(); }}>
      <span className="flex-1 py-1.5">{label}{hint && <span className="block text-xs text-mute">{hint}</span>}</span>
      {shortcut && <kbd className="font-sans text-xs text-mute">{shortcut}</kbd>}
      <span className={`flex items-center w-8 h-[18px] px-0.5 rounded-full transition-colors ${checked ? 'bg-accent' : 'bg-ink/25'}`}>
        <span className={`h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-3.5' : ''}`} />
      </span>
    </button>
  );
}

export function WatchMoreMenu({
  prefs, setPrefs, toggleAutoPause, toggleBilingual, speed, setSpeed, ankiReady, ankiIdle, hasTarget,
  toAnki, onAskTutor, onSnap, phrases, maskItems, keyOf, legend, onFinish,
}: WatchMenuProps) {
  const t = useT();
  const [pane, setPane] = useState<Pane | null>(null);
  const titles = { tools: t('watch.tools'), display: t('watch.display'), keys: t('shortcuts.title') };
  const tools: MenuItem[] = [];
  const shortcuts = [...legend];
  const action = (label: string, id: string, onClick: () => void, disabled = false) => {
    tools.push({ label: <><span className="flex-1">{label}</span><kbd className="font-sans text-xs text-mute whitespace-nowrap">{keyOf(id)}</kbd></>, onClick, disabled });
  };
  if (onAskTutor) {
    action(t('tutor.askBtn'), 'tutor', onAskTutor, !hasTarget);
    shortcuts.push([keyOf('tutor'), t('keys.watchTutor')]);
  }
  if (ankiReady) action(t('watch.sendAnki'), 'anki', toAnki, !ankiIdle || !hasTarget);
  if (onSnap) {
    action(t('watch.snapFrame'), 'snap', onSnap);
    shortcuts.push([keyOf('snap'), t('watch.snapFrame')]);
  }
  const link = (target: Pane) => (
    <button type="button" role="menuitem" className={row} onClick={() => setPane(target)}>
      <span className="flex-1">{titles[target]}</span><ChevronRight size={15} className="text-mute" />
    </button>
  );
  return (
    <Menu up className="!mb-9 w-[288px] max-h-[calc(100vh-120px)] overflow-y-auto overscroll-contain"
      onOpenChange={open => { if (!open) setPane(null); }}
      items={pane === 'tools' ? tools : pane === 'display' ? maskItems : []}
      trigger={(open, toggle) => (
        <Btn square size="sm" flat onClick={toggle} title={t('home.more')} aria-label={t('home.more')}
          aria-expanded={open} className={open ? '!bg-shade !text-ink' : ''}>
          <MoreHorizontal size={18} />
        </Btn>
      )}
    >
      {pane && (
        <button type="button" className={`${row} font-medium`} aria-label={t('reader.back')} onClick={() => setPane(null)}>
          <ChevronLeft size={16} />{titles[pane]}
        </button>
      )}
      {!pane && <>
        <div className="px-2.5 pt-2 pb-1 flex flex-col gap-1.5 text-xs text-mute">
          <span>{t('watch.speed')}</span>
          <Seg<number> size="sm" className="w-full [&>button]:flex-1 [&>button]:px-0" value={speed} onChange={setSpeed}
            options={SPEEDS.watch.map(s => ({ value: s, label: `${s}×` }))} />
          <span className="mt-1 flex justify-between">{t('watch.subtitles')}<kbd className="font-sans">{keyOf('subs')}</kbd></span>
          <Seg size="sm" className="w-full [&>button]:flex-1" value={prefs.subs} onChange={subs => setPrefs({ subs })}
            options={SUBS.map(s => ({ value: s, label: t(`watch.subsShort_${s}`) }))} />
        </div>
        <SwitchRow label={t('watch.autoPause')} checked={prefs.autoPause} toggle={toggleAutoPause} shortcut={keyOf('autoPause')} />
        <div className="my-1 mx-2 border-t border-line" />
        {onFinish && <button type="button" role="menuitem" data-watch-finish className={row} onClick={onFinish}><span className="flex-1">{t('watch.markDone')}</span></button>}
        {tools.length > 0 && link('tools')}
        {link('display')}
        {link('keys')}
      </>}
      {pane === 'display' && <>
        <SwitchRow label={t('watch.dualSubs')} checked={prefs.watchTrans} toggle={toggleBilingual} hint={t('watch.dualHint')} />
        {phrases.available && <SwitchRow label={t('phrases.hints')} checked={phrases.on} toggle={() => phrases.set(!phrases.on)} />}
        <SwitchRow label={t('watch.pin')} checked={prefs.pin} toggle={() => setPrefs({ pin: !prefs.pin })} />
      </>}
      {pane === 'keys' && (
        <dl aria-label={titles.keys} tabIndex={0} className="max-h-[min(448px,calc(100vh-180px))] overflow-y-auto overscroll-contain text-[13px] leading-5 text-ink">
          {shortcuts.map(([key, label]) => (
            <div key={label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-2.5 py-1 even:bg-shade rounded-md">
              <dt>{label}</dt>
              <dd className="text-mute whitespace-nowrap"><kbd className="font-sans">{key}</kbd></dd>
            </div>
          ))}
        </dl>
      )}
    </Menu>
  );
}

export function WatchLoopCount({ times, disabled }: { times: LoopTimes; disabled: boolean }) {
  const t = useT();
  const label = (n: LoopTimes) => n ? t('transport.loopN', { n }) : t('transport.loopForever');
  return (
    <Menu up className="!mb-9 !min-w-28" items={LOOP_TIMES.map(n => ({
      label: <><span className="flex-1">{label(n)}</span>{times === n && <Check size={15} className="text-accent" />}</>,
      onClick: () => setLoopTimes(n), disabled,
    }))} trigger={(open, toggle) => (
      <Btn size="sm" flat disabled={disabled} onClick={toggle} aria-expanded={open} title={t('watch.loopCount')}
        aria-label={`${t('watch.loopCount')} · ${label(times)}`} className="!px-1.5 !gap-0.5 !text-accent">
        {label(times)}<ChevronDown size={13} />
      </Btn>
    )} />
  );
}
