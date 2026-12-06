// Reader, podcasts, starter episodes and supporter activation. All code is open source (AGPL):
// this folder ships with the public repo too. If it is ever left out, `@pro` falls back to
// utils/proStub.ts (vite.config.ts / tsconfig.json). Keep the exports in step with the stub (test-pro-stub.mjs).
import ReaderPage from './ReaderPage';
import ListenPage from './ListenPage';
import PodcastPickerView from './PodcastPicker';
import type { ProListen, ProPodcastPicker, ProReader } from '../utils/proStub';
import type React from 'react';

export const Reader: ProReader | null = ReaderPage;
export { cancelTrans, mergeTransLines, translateSelectedLines } from './transPrep';
export const PodcastPicker: ProPodcastPicker | null = PodcastPickerView;
export const Listen: ProListen | null = ListenPage;
export { podcastRate } from './ListenCoach';
export { default as ProFooter } from './ProFooter';
export { ProHost } from './LicenseDialogs';
export { StarterHost, HomeStarter } from './Starter';
// The official build updates itself from linguaclipapp.com (docs/update.md).
export const UPDATES = true;
