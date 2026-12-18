// 学习页的「保留原声，释放空间」单集入口（docs/keep-audio.md §6）：素材「…」菜单项（与归档、删除分开）+ 对话框；
// 看剧小结点过的那一集在回到学习页、记录读到后自动打开（播放器已退出，不再占着原片）。
import React, { useCallback, useEffect, useState } from 'react';
import type { VideoRecord } from '../types';
import type { MenuItem } from './ui';
import { useT } from '../utils/i18n';
import { isImage, isTextOnly, mediaKindOf } from '../utils/mediaKind';
import { takeKeepReleaseAsk } from '../utils/keepReleaseAsk';
import KeepReleaseDialog from './KeepReleaseDialog';

/** 有原片路径、导入完成、此刻不是「只留原声」的视频 / 播客才给入口。 */
export const canKeepRelease = (v: VideoRecord, kept: boolean) =>
  !v.importJob && !!v.videoPath && !kept && !isImage(v) && !isTextOnly(v) && mediaKindOf(v) !== 'article';

export function useKeepRelease(records: readonly VideoRecord[] | null, kept: (id: string) => boolean, onChanged: () => void) {
  const t = useT();
  const [open, setOpen] = useState<VideoRecord | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => { const id = takeKeepReleaseAsk(); if (id) setAsked(id); }, []);
  useEffect(() => {
    if (!asked || !records) return;
    const rec = records.find(r => r.id === asked);
    setAsked(null);
    if (rec && canKeepRelease(rec, false)) setOpen(rec);
  }, [asked, records]);
  const menuItem = useCallback((v: VideoRecord): MenuItem | null =>
    (canKeepRelease(v, kept(v.id)) ? { label: t('keepRel.menu'), onClick: () => setOpen(v) } : null), [kept, t]);
  const view = open ? <KeepReleaseDialog record={open} onClose={() => { setOpen(null); onChanged(); }} onChanged={onChanged} /> : null;
  return { menuItem, view };
}
