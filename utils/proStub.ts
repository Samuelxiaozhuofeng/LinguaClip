import type React from 'react';
import type { VideoRecord } from '../types';
import type { ReadBy } from './storage';
import type { StudyWay, WaySelectOpts } from './studyWays';
import type { TransTo } from './transCache';
import type { TranslateSelectedLines } from './speakDrill/contract';
import type { KeepAudioRow } from './keepAudioPure';

// What `@pro` gives when the pro/ folder isn't there (a build with pro/ removed): no
// reader, nothing to cancel or translate. pro/index.ts exports the same names (test-pro-stub.mjs guards it).
export type ProReader = React.FC<{
  record: VideoRecord;
  by: ReadBy;
  startSec?: number;
  hasListen?: boolean;
  onSwitchWay?: (way: StudyWay, sec: number, opts?: WaySelectOpts) => void;
  direct?: boolean;
  keptSound?: KeepAudioRow; // original gone, its kept original sound (docs/keep-audio.md §5)
  onExit: (looked: number) => void;
}>;

export const Reader: ProReader | null = null;
export const cancelTrans = async (_id: string): Promise<void> => {};
// Picked-line translation for the speaking drill: nothing to translate with, so nothing comes back
// (the drill then only uses lines that already have a hint).
export const translateSelectedLines: TranslateSelectedLines = async () => ({});
// Per-line merge into <id>.trans.json: no translation store here, so nothing is written; returns the
// patch laid over empty lines (same shape as the real merge's result).
export const mergeTransLines = async (
  _recordId: string,
  texts: string[],
  _to: TransTo,
  patch: Record<number, string | null | undefined> | readonly (string | null)[],
  _opts?: { preferIncoming?: boolean },
): Promise<(string | null)[]> =>
  texts.map((_, i) => {
    const v = (patch as Record<number, string | null | undefined>)[i];
    return typeof v === 'string' && v ? v : null;
  });
// Podcasts (docs/private/podcast.md): the add dialog / empty page, the listening page for
// records with no picture. null = no podcast tab, "watch" as before.
export type ProPodcastPicker = React.FC<{ onClose?: () => void; onOpen: (r: VideoRecord) => void }>;
export const PodcastPicker: ProPodcastPicker | null = null;
export type ProListen = React.FC<{
  record: VideoRecord;
  startSec?: number;
  hasReader?: boolean;
  onSwitchWay?: (way: StudyWay, sec: number, opts?: WaySelectOpts) => void;
  onExit: () => void;
  onPractice: () => void;
  onOpen?: (r: VideoRecord) => void;
}>;
export const Listen: ProListen | null = null;
export const podcastRate = (_r: VideoRecord): string | null => null; // an episode card's speaking rate
// Bottom line of Settings; null = the sponsor link stays.
export const ProFooter: React.FC | null = null;
// Activation / manage dialogs + license check at launch, mounted once at the root.
export const ProHost: React.FC | null = null;
// The ready-made starter episodes (docs/starter.md): opens a finished download; HomeStarter shows them on the empty home screen.
export const StarterHost: React.FC<{ here: boolean; onLand?: () => void; onOpen: (r: VideoRecord) => void }> | null = null;
export const HomeStarter: React.FC<{ onOpen: (r: VideoRecord) => void }> | null = null;
// No self-update: it would swap a self-built copy for the official build.
export const UPDATES = false;
