// Chinese dictionary — aggregates per-domain copy modules under utils/i18n/zh/.
// Typed against the English dictionary's keys so a missing translation fails `tsc`.
import type { en } from './i18n.en';
import { zhCore } from './i18n/zh/core';
import { zhImport } from './i18n/zh/import';
import { zhStudio } from './i18n/zh/studio';
import { zhReader } from './i18n/zh/reader';
import { zhLookup } from './i18n/zh/lookup';
import { zhReviewCards } from './i18n/zh/reviewCards';
import { zhSettings } from './i18n/zh/settings';
import { zhKeybindings } from './i18n/zh/keybindings';
import { zhSyncBackup } from './i18n/zh/syncBackup';
import { zhSpeak } from './i18n/zh/speak';
import { zhTurn } from './i18n/zh/turn';
import { zhExpr } from './i18n/zh/expr';
import { zhExprWrite } from './i18n/zh/exprWrite';
import { zhPicture } from './i18n/zh/picture';
import { zhPictureSync } from './i18n/zh/pictureSync';
import { zhMobileStudy } from './i18n/zh/mobileStudy';
import { zhMobileSettings } from './i18n/zh/mobileSettings';
import { zhListenReview } from './i18n/zh/listenReview';
import { zhPlaylist } from './i18n/zh/playlist';
import { zhHomeShelf } from './i18n/zh/homeShelf';
import { zhKeepAudio } from './i18n/zh/keepAudio';
import { zhKeepRelease } from './i18n/zh/keepRelease';
import { zhKeepSync } from './i18n/zh/keepSync';

export const zh: Record<keyof typeof en, string> = {
  ...zhCore,
  ...zhImport,
  ...zhStudio,
  ...zhReader,
  ...zhLookup,
  ...zhReviewCards,
  ...zhSettings,
  ...zhKeybindings,
  ...zhSyncBackup,
  ...zhSpeak,
  ...zhTurn,
  ...zhExpr,
  ...zhExprWrite,
  ...zhPicture,
  ...zhPictureSync,
  ...zhMobileStudy,
  ...zhMobileSettings,
  ...zhListenReview,
  ...zhPlaylist,
  ...zhHomeShelf,
  ...zhKeepAudio,
  ...zhKeepRelease,
  ...zhKeepSync,
} as const;
