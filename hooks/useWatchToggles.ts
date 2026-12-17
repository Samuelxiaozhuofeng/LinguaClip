// 看剧页的三个开关键（字幕档 C、句尾暂停 P、单句循环）及其提示；拆自 WatchPage 以守住单文件行数。
import type { WatchPrefs, WatchSubs } from '../utils/storage';
import type { DictKey } from '../utils/i18n';
import { useT } from '../utils/i18n';
import type { useWatchLoop } from './useWatchLoop';

const SUBS: WatchSubs[] = ['show', 'blur', 'hide'];

export function useWatchToggles({ prefs, setPrefs, loop, say, sayText }: {
  prefs: WatchPrefs;
  setPrefs: (patch: Partial<WatchPrefs>) => void;
  loop: ReturnType<typeof useWatchLoop>;
  say: (key: DictKey) => void;
  sayText: (text: string) => void;
}) {
  const t = useT();
  const cycleSubs = () => {
    const subs = SUBS[(SUBS.indexOf(prefs.subs) + 1) % SUBS.length];
    setPrefs({ subs });
    say(`watch.subs_${subs}` as DictKey);
  };
  const toggleAutoPause = () => {
    setPrefs({ autoPause: !prefs.autoPause });
    say(prefs.autoPause ? 'watch.autoPauseOff' : 'watch.autoPauseOn');
  };
  const onToggleLoop = () => {
    const on = loop.toggleLoop();
    const times = loop.times ? t('transport.loopN', { n: loop.times }) : t('transport.loopForever');
    sayText(on ? t('watch.loopOn', { times }) : t('watch.loopOff'));
  };
  return { cycleSubs, toggleAutoPause, onToggleLoop };
}
