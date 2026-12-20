// English dictionary — aggregates per-domain copy modules under utils/i18n/en/.
// utils/i18n.zh.ts must supply a value for every key here (Record<keyof typeof en, string>),
// so a missing Chinese translation is a type error, not a silent gap.
import { enCore } from './i18n/en/core';
import { enImport } from './i18n/en/import';
import { enStudio } from './i18n/en/studio';
import { enReader } from './i18n/en/reader';
import { enLookup } from './i18n/en/lookup';
import { enReviewCards } from './i18n/en/reviewCards';
import { enSettings } from './i18n/en/settings';
import { enKeybindings } from './i18n/en/keybindings';
import { enSyncBackup } from './i18n/en/syncBackup';
import { enSpeak } from './i18n/en/speak';
import { enTurn } from './i18n/en/turn';
import { enExpr } from './i18n/en/expr';
import { enExprWrite } from './i18n/en/exprWrite';
import { enPicture } from './i18n/en/picture';
import { enPictureSync } from './i18n/en/pictureSync';
import { enMobileStudy } from './i18n/en/mobileStudy';
import { enMobileSettings } from './i18n/en/mobileSettings';
import { enListenReview } from './i18n/en/listenReview';
import { enPlaylist } from './i18n/en/playlist';
import { enHomeShelf } from './i18n/en/homeShelf';
import { enKeepAudio } from './i18n/en/keepAudio';
import { enKeepRelease } from './i18n/en/keepRelease';
import { enKeepSync } from './i18n/en/keepSync';

export const en = {
  ...enCore,
  ...enImport,
  ...enStudio,
  ...enReader,
  ...enLookup,
  ...enReviewCards,
  ...enSettings,
  ...enKeybindings,
  ...enSyncBackup,
  ...enSpeak,
  ...enTurn,
  ...enExpr,
  ...enExprWrite,
  ...enPicture,
  ...enPictureSync,
  ...enMobileStudy,
  ...enMobileSettings,
  ...enListenReview,
  ...enPlaylist,
  ...enHomeShelf,
  ...enKeepAudio,
  ...enKeepRelease,
  ...enKeepSync,
} as const;
