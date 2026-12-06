import React, { useEffect } from 'react';
import { Play, Pause, SkipBack, SkipForward, RotateCcw, Repeat, Bookmark, PlusCircle, Mic, Check, X, Loader2, MoreHorizontal, Keyboard } from 'lucide-react';
import { usePracticeContext } from '../hooks/usePracticeContext';
import { Btn, Menu, MenuItem, Seg } from './ui';
import { useT } from '../utils/i18n';
import { formatCombo, matches, useShortcuts } from '../utils/shortcuts';
import { useLoop, setLoopTimes, LOOP_TIMES } from '../utils/loop';
import { LearningMode, BlurPlaybackMode } from '../types';
import { SPEEDS } from '../utils/speedPref';
import { SLOW_REPLAY_RATE } from '../utils/studyWays';
import { useMaskMenu } from './SubtitleMask';
import VolumeControl from './VolumeControl';
import { useFrameSnap } from './FrameSnap';
import { resolveDictLang } from '../utils/resolveDictLang';
import { isAudioRecord } from '../utils/desktop';

// The remote along the bottom of the practice sheet: save / Anki / volume / speed on the left,
// the play controls in the middle, a "…" on the right for the rarer settings (loop times,
// plus whatever the page adds: cloze level, video size, breakdown, the key legend).
const Transport: React.FC<{ menuItems: MenuItem[]; menuPanel?: React.ReactNode; pinned: boolean; onTogglePinned: () => void }> = ({ menuItems, menuPanel, pinned, onTogglePinned }) => {
  const t = useT();
  const { practice, video, saved, anki, actions } = usePracticeContext();
  const loop = useLoop();
  const noLoop = practice.learningMode === LearningMode.BLUR && practice.blurPlaybackMode === BlurPlaybackMode.CONTINUOUS;
  const { isPlaying, volume, playbackSpeed, lineSlowed } = video;
  const shownSpeed = lineSlowed ? SLOW_REPLAY_RATE : playbackSpeed; // this line's replays are slowed: show 0.75×
  const { isCurrentSaved } = saved;
  const { ankiConfig, ankiStatus } = anki;

  const ankiReady = !!ankiConfig?.card;
  const recording = ankiStatus === 'recording';

  const ankiFace = () => {
    switch (ankiStatus) {
      case 'recording': return { icon: <Mic size={15} />, label: t('transport.rec') };
      case 'adding': return { icon: <Loader2 size={15} className="animate-spin" />, label: t('transport.adding') };
      case 'success': return { icon: <Check size={15} />, label: t('common.added') };
      case 'error': return { icon: <X size={15} />, label: t('common.failed') };
      default: return { icon: <PlusCircle size={15} />, label: 'Anki' };
    }
  };
  const af = ankiFace();
  const combos = useShortcuts();
  const withKey = (label: string, id: string) => `${label} (${formatCombo(combos[`dict.${id}`])})`;
  const maskItems = useMaskMenu(practice.videoId, 'dict.mask');
  const speedItems: MenuItem[] = SPEEDS.dictation.map(s => ({
    label: <><span className="flex-1 tabular-nums">{s}×</span>{s === shownSpeed && <Check size={15} className="text-accent" />}</>,
    onClick: () => actions.onSetPlaybackSpeed(s),
  }));
  const speedKeys = t('transport.speedKeys', { slower: formatCombo(combos['dict.slower']), faster: formatCombo(combos['dict.faster']), reset: formatCombo(combos['dict.speedReset']) });
  // This frame → a picture-word scene (docs/picture.md「看剧时截一帧」); language resolved only on a snap.
  const snap = useFrameSnap({
    media: video.videoRef, sourceId: practice.videoId, name: practice.videoName, listenKey: 'dict.snap',
    lang: () => resolveDictLang(practice.videoLang, practice.fullSubtitles.map(s => s.text)),
    line: () => practice.subtitles[practice.currentSubtitleIndex]?.text ?? null,
    keysOn: !practice.showSectionComplete && !practice.showComplete && !recording && !saved.showSavedList,
    hasPicture: !practice.practiceRecord || !isAudioRecord(practice.practiceRecord),
  });
  const items: MenuItem[] = [...menuItems, ...snap.items, ...maskItems, { label: <><Keyboard size={15} /> {pinned ? t('keys.hide') : t('keys.show')}</>, onClick: onTogglePinned }];

  // dict.save = the bookmark button, typing or not (docs/shortcuts.md B3). Same guard as BlurLine's
  // dict.revealLine: not while composing, recording or under a done overlay; review and dialogs stop it first.
  const keysOn = !practice.showSectionComplete && !practice.showComplete && !recording;
  const toggleSave = actions.onToggleSaveCurrent;
  useEffect(() => {
    if (!keysOn) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || !matches(e, 'dict.save')) return;
      e.preventDefault();
      toggleSave();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keysOn, toggleSave]);

  return (
    <footer className={`relative shrink-0 h-[76px] px-6 lg:px-24 flex items-center text-mute transition-colors ${recording ? 'bg-accent-soft' : ''}`}>
      <div className="flex-1 min-w-0 flex items-center gap-0.5 -ml-2">
        <Btn square size="sm" flat onClick={actions.onToggleSaveCurrent} title={withKey(isCurrentSaved ? t('transport.unsaveLine') : t('transport.saveLine'), 'save')} className={isCurrentSaved ? '!text-accent' : ''}>
          <Bookmark size={17} fill={isCurrentSaved ? 'currentColor' : 'none'} />
        </Btn>
        {ankiReady && (
          <Btn size="sm" flat disabled={ankiStatus !== 'idle'} onClick={actions.onAddToAnki} title={withKey(t('transport.sendToAnki'), 'anki')} className={ankiStatus === 'idle' ? '' : '!opacity-100 !text-ink'}>
            {af.icon} <span className="hidden sm:inline">{af.label}</span>
          </Btn>
        )}
        <VolumeControl volume={volume} onChange={actions.onSetVolume} />
        {/* The one place to pick a speed; ⌘[ / ⌘] / ⌘0 step it (docs/phrase.md「听写页底栏」). */}
        <Menu up align="left" className="!min-w-[9rem] w-max" items={speedItems}
          footer={<p className="px-2.5 pt-1.5 pb-1 mt-1 border-t border-line text-xs text-mute whitespace-nowrap">{speedKeys}</p>}
          trigger={(open, toggle) => (
            <Btn size="sm" disabled={recording} onClick={toggle} title={`${lineSlowed ? t('studio.slowReplayPill') : t('transport.speed')} · ${speedKeys}`} aria-label={t('transport.speed')}
              className={`ml-1 !px-2.5 min-w-[3rem] tabular-nums ${shownSpeed !== 1 ? '!text-accent' : ''} ${lineSlowed ? 'underline decoration-dotted underline-offset-4' : ''} ${open ? '!bg-line' : ''}`}>
              {shownSpeed}×
            </Btn>
          )} />
        {recording && <span className="ml-2 truncate text-xs blink text-accent">{t('transport.recordingBanner')}</span>}
      </div>

      <div className="flex items-center gap-2 shrink-0 text-ink">
        <Btn square flat onClick={() => actions.onSkip('prev')} title={withKey(t('transport.previousLine'), 'prev')} className="!text-ink"><SkipBack size={18} /></Btn>
        <Btn square flat onClick={() => actions.onReplayCurrent()} title={withKey(t('transport.replayLine'), 'replay')} className="!text-ink"><RotateCcw size={18} /></Btn>
        <Btn square flat onClick={actions.onToggleLoop} disabled={noLoop} aria-pressed={loop.on && !noLoop}
          title={noLoop ? t('transport.loopNo') : withKey(t(loop.on ? 'transport.loopOn' : 'transport.loopOff'), 'loop')}
          className={`relative ${loop.on && !noLoop ? '!text-accent' : '!text-ink'}`}>
          <Repeat size={18} />
          {loop.on && !noLoop && loop.times > 0 && <span className="absolute right-0.5 bottom-0.5 text-[10px] font-semibold leading-none">{loop.times}</span>}
        </Btn>
        <button type="button" onClick={e => { e.currentTarget.blur(); actions.onTogglePlay(); }} title={withKey(isPlaying ? t('transport.pauseSpace') : t('transport.playSpace'), 'play')}
          aria-label={isPlaying ? t('transport.pauseSpace') : t('transport.playSpace')}
          className="press w-12 h-12 rounded-full bg-accent text-white flex items-center justify-center">
          {isPlaying ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" className="ml-0.5" />}
        </button>
        <Btn square flat onClick={() => actions.onSkip('next')} title={withKey(t('transport.nextLine'), 'next')} className="!text-ink"><SkipForward size={18} /></Btn>
      </div>

      <div className="flex-1 flex justify-end -mr-2">
        <Menu up items={items} className="w-[300px]" trigger={(open, toggle) => (
          <Btn square size="sm" flat onClick={toggle} title={t('home.more')} aria-label={t('home.more')} className={open ? '!bg-shade !text-ink' : ''}>
            <MoreHorizontal size={18} />
          </Btn>
        )}>
          <div className="px-2.5 py-2 flex flex-col gap-2">
            <span className="text-xs text-mute">{t('transport.loopTimes')}</span>
            <Seg size="sm" className="w-full [&>button]:flex-1" value={loop.times} onChange={setLoopTimes} options={LOOP_TIMES.map(n => ({ value: n, label: n ? t('transport.loopN', { n }) : t('transport.loopForever') }))} />
          </div>
          {menuPanel}
          <div className="my-1.5 mx-1 border-t border-line" />
        </Menu>
      </div>
      {snap.view}
    </footer>
  );
};

export default Transport;
