// 启动练习时原片不在本机的分路（docs/keep-audio.md §5「启动路由」）：只留原声的素材回听 / 读字幕直接进，
// 别的练法说明情况并给「重新关联原片」；清单读不出照实说。重新关联原片的入口也收在这里：有清单时先核验身份（utils/keepAudioRelink.ts），错集拒绝。
import type { VideoRecord } from '../types';
import type { PanelChoice } from '../components/CustomPanel';
import { dialog } from '../components/Dialog';
import { pickVideoPath } from '../utils/desktop';
import { mediaCaps } from '../utils/keepAudioCaps';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import * as VideoStorage from '../utils/videoStorage';
import { loadKeepAudio } from '../utils/keepAudioStore';
import { verifyRelink } from '../utils/keepAudioRelink';
import { adoptRelinked, relinkDeps } from '../utils/keepAudioReleaseRun';
import { revokeAppMade } from '../utils/keepAudioMade';
import { repointVideo } from '../utils/review';
import { t, type DictKey } from '../utils/i18n';

export type MissingRoute = { kind: 'kept'; row: KeepAudioRow } | { kind: 'pick' } | { kind: 'cancel' };

/** 片段模式能接的练法：读字幕、从入口直接进的独立回听。 */
export const keptChoice = (c: PanelChoice) => c.kind === 'read' || (c.kind === 'watch' && !!c.initialReplay);

/** 原片不在时这次怎么走：kept = 用片段 / 文字直接进；pick = 走重新关联原片；cancel = 用户不选。 */
export async function routeMissingVideo(record: VideoRecord, choice: PanelChoice): Promise<MissingRoute> {
  const caps = await mediaCaps(record);
  if (caps.mode === 'kept' && caps.row) {
    if (keptChoice(choice)) return { kind: 'kept', row: caps.row };
    // swapped：旧路径上有文件，但不是当时的原片（大小 / 首尾哈希不符）。
    const [title, body] = caps.swapped ? ['keep.swappedTitle', 'keep.swappedBody'] as const : ['keep.onlyTitle', 'keep.onlyBody'] as const;
    const ok = await dialog.confirm(t(title), t(body, { name: record.videoFileName }), { ok: t('keep.relinkOk') });
    return ok ? { kind: 'pick' } : { kind: 'cancel' };
  }
  if (caps.keep === 'unknown') {
    const ok = await dialog.confirm(t('keep.unknownTitle'), t('keep.unknownBody', { name: record.videoFileName }), { ok: t('keep.relinkOk') });
    return ok ? { kind: 'pick' } : { kind: 'cancel' };
  }
  const ok = await dialog.confirm(t('app.pickVideoTitle'), t('app.pickVideoBody', { name: record.videoFileName }), { ok: t('app.pickVideoOk') });
  return ok ? { kind: 'pick' } : { kind: 'cancel' };
}

/** 重新关联原片：选文件 → 核验 → 写回 videoPath。返回新路径；用户取消 / 核验不通过 = null。 */
export async function relinkOriginal(record: VideoRecord, stale?: () => boolean): Promise<string | null> {
  const picked = await pickVideoPath();
  if (!picked || stale?.()) return null;
  return (await applyRelink(record.id, record.videoFileName, picked)) ? picked : null;
}

/**
 * 把选好的文件关联给这集（复习卡「重新关联」也走这里）：有可用清单 → 时长 / 音轨 / 3 处声音包络比对，不吻合拒绝并说明哪一步不符；
 * 通过或没有清单 → 写回记录（记录可能已删，卡照样跟过去）+ 卡片 videoPath，清单去掉 released 并记下新文件的大小 / 首尾哈希
 * （之后按它核对「路径上的文件是不是这个原片」；片段不删）；旧路径的所有权证据撤销。
 * 清单读不出时没有参照可比，照旧直接关联（与之前一致）。看完、进度、原始位置都不动。
 */
export async function applyRelink(videoId: string, name: string, picked: string): Promise<boolean> {
  const oldPath = (await VideoStorage.getVideoRecord(videoId).catch(() => null))?.videoPath;
  const load = await loadKeepAudio(videoId);
  if (load.status === 'ok' && load.row.lines.some(l => !l.lost)) {
    const v = await verifyRelink(load.row, picked, relinkDeps());
    if ('why' in v) {
      await dialog.alert(t('keepRelink.failTitle'), t(`keepRelink.why_${v.why}` as DictKey, { name, detail: v.detail ?? '' }));
      return false;
    }
  }
  await VideoStorage.patchVideoRecord(videoId, { videoPath: picked }).catch(console.error);
  await repointVideo(videoId, picked).catch(console.error);
  if (oldPath && oldPath !== picked) revokeAppMade(oldPath);
  if (load.status === 'ok') await adoptRelinked(videoId, picked).catch(console.error);
  return true;
}
