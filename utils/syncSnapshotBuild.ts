// 本地设备同步快照构建、对端快照解析校验与未就绪重映射回退辅助（为词汇脑与成长账本预留扩展空间）
import type { VideoRecord } from '../types';
import { clipFiles } from './backup';
import { getAllVideosFromDB } from './fileSystemAccess';
import { isImage } from './mediaKind';
import { isPictureId } from './picture/ids';
import { isPickHoldActive, readPickHoldsFromReviewMeta } from './exprWrite/pickHold';
import { pickSourceLang } from './exprWrite/source';
import { getAllReadGloss, getAllReadLooked, getAllReadPos } from './readLooked';
import { readAll, type ReviewCard } from './review';
import { getAllCustomPos, getAllLastWay, getAllWatchPos } from './storage';
import { cleanSyncAudioOffer } from './syncAudioMerge';
import { srtHash } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { mergeSnapshots, type SyncMergeOptions, type SyncMergeResult } from './syncMerge';
import { readPosAt, readSyncMetaFromReviewMeta, type PendingClipEntry } from './syncMeta';
import { collectSafeSettings, extractSettingsMeta, readKeptOrphans } from './syncSettingsApply';
import {
  SYNC_FORMAT, type DeviceSnapshot,
  type SyncAudioOffer, type SyncPlatform, type SyncVideoHeader,
} from './syncTypes';
import { readDaysDev } from './today';
import {
  computeVocabStatsFromMeta, extractLedgerFromReviewMeta, mergeVocabMonthly, monthOf,
  sanitizeLedgerDev, sanitizeVocabMonthly,
} from './growthLedger';
import { sanitizeRelistenState } from './relisten';
import { sanitizeCardFocusFields, sanitizeMetaFocusFields } from './reviewFocusPure';
import {
  canonicalVocabJson, entryDominatedBy, extractVocabFromReviewMeta, pruneCompactedDelta,
  sanitizeVocabBaseRefs, sanitizeVocabDeltaByLang,
  type VocabBaseRow, type VocabDeltaRow, type VocabEntry,
} from './vocabSync';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface BuildSnapshotOptions {
  platform: SyncPlatform;
  ownDir: string;
  clipPacks?: Record<string, string[]>;
  audioOffers?: Record<string, SyncAudioOffer>;
  audioHave?: string[];
  audioAck?: Record<string, string>;
  lastMergedAt?: number;
  now?: number;
  /** Newly compacted bases waiting for L1a publish before pruning local IDB delta. */
  compactedVocab?: Record<string, { newBase: Record<string, VocabEntry>; compactCutTs: number }>;
}

export interface LocalSnapshotBundle {
  snapshot: DeviceSnapshot;
  subsByHash: Record<string, string>;
  vocabByHash: Record<string, string>;
  vocabEntriesByHash: Record<string, Record<string, VocabEntry>>;
  vocabBases: Record<string, VocabBaseRow>;
  vocabDeltas: Record<string, VocabDeltaRow>;
  vocabPeerCache: Record<string, Record<string, VocabEntry>>;
  localClipFiles: string[];
  rawVideos: VideoRecord[];
  rawCards: ReviewCard[];
  pendingClips: Record<string, PendingClipEntry>;
}

/** Collect a complete local L1a DeviceSnapshot plus local subtitle bodies & clip names. */
export async function buildLocalSnapshot(opts: BuildSnapshotOptions): Promise<LocalSnapshotBundle> {
  const now = opts.now ?? Date.now();
  const devId = getSyncDeviceId();
  const [rawVideos, review] = await Promise.all([getAllVideosFromDB() as Promise<VideoRecord[]>, readAll()]);
  const { cardMeta, tombstones, pendingClips, idRedirects } = readSyncMetaFromReviewMeta(review.meta);
  const prevSettingsMeta = extractSettingsMeta(review.meta);

  const subsByHash: Record<string, string> = {};
  const videos: SyncVideoHeader[] = [];
  for (const r of rawVideos) {
    if (r.importJob) continue; // skip unfinished / failed imports
    if (isImage(r) || isPictureId(r.id)) continue; // picture scenes never enter sync snapshots (docs/picture.md red line 4)
    const hash = r.subtitleText ? srtHash(r.subtitleText) : '';
    if (hash && r.subtitleText) subsByHash[hash] = r.subtitleText;
    const { subtitleText: _st, videoFileHandle: _fh, importJob: _ij, ...rest } = r;
    videos.push({ ...rest, srtHash: hash, bornAt: r.dateAdded || 0 });
  }

  const cleanVideoTombstones: typeof tombstones.videos = {};
  for (const [vid, t] of Object.entries(tombstones.videos ?? {})) {
    if (!isPictureId(vid)) cleanVideoTombstones[vid] = t;
  }
  const pickHolds = readPickHoldsFromReviewMeta(review.meta);
  const cardById = new Map(review.cards.map(c => [c.id, c]));
  const heldIds = new Set<string>();
  const cleanCardTombs: Record<string, number> = { ...tombstones.cards };
  for (const [cid, hold] of Object.entries(pickHolds)) {
    const c = cardById.get(cid);
    if (!c || !isPickHoldActive(c, cardMeta[cid], hold, now)) continue;
    heldIds.add(cid);
    if (hold.prevTomb > 0 && hold.prevTomb > (cleanCardTombs[cid] ?? 0)) {
      cleanCardTombs[cid] = hold.prevTomb;
    }
  }
  const cleanTombstones = { ...tombstones, videos: cleanVideoTombstones, cards: cleanCardTombs };
  const publishedCards = heldIds.size ? review.cards.filter(c => !heldIds.has(c.id)) : review.cards;
  const publishedCardMeta = heldIds.size
    ? Object.fromEntries(Object.entries(cardMeta).filter(([cid]) => !heldIds.has(cid)))
    : cardMeta;

  const readLooked = getAllReadLooked(), readGloss = getAllReadGloss();
  // Self-heal keptOrphans for every local picture card and expr-write word card so older peers never flag them as orphans.
  const selfKeptCardIds = publishedCards
    .filter(c => isPictureId(c.videoId) || !!pickSourceLang(c.videoId))
    .map(c => c.id);
  const keptOrphans = [...new Set([...readKeptOrphans().filter(id => !heldIds.has(id)), ...selfKeptCardIds])].sort();
  const settings = collectSafeSettings(prevSettingsMeta, devId, now);
  const localClipFiles = clipFiles(review.cards);

  const audioOffers = opts.audioOffers && Object.keys(opts.audioOffers).length > 0 ? opts.audioOffers : undefined;
  const audioHave = opts.audioHave
    ? [...new Set(opts.audioHave.filter(x => typeof x === 'string' && !!x))].sort()
    : [];
  const audioAck: Record<string, string> = {};
  if (opts.audioAck) {
    for (const k of Object.keys(opts.audioAck).sort()) {
      const v = opts.audioAck[k];
      if (k && typeof v === 'string' && v) audioAck[k] = v;
    }
  }

  const vocab = extractVocabFromReviewMeta(review.meta);
  const vocabBase: Record<string, string> = {};
  const vocabByHash: Record<string, string> = {};
  const vocabEntriesByHash: Record<string, Record<string, VocabEntry>> = { ...vocab.peerCache };
  for (const [lang, row] of Object.entries(vocab.bases)) {
    vocabBase[lang] = row.hash;
    vocabByHash[row.hash] = canonicalVocabJson(row.entries);
    vocabEntriesByHash[row.hash] = row.entries;
  }
  const vocabDelta: Record<string, Record<string, VocabEntry>> = {};
  for (const [lang, row] of Object.entries(vocab.deltas)) {
    const compacted = opts.compactedVocab?.[lang];
    const baseEntries = vocab.bases[lang]?.entries;
    const rawEntries = compacted ? pruneCompactedDelta(row.entries, compacted.newBase, compacted.compactCutTs) : row.entries;
    const entries: Record<string, VocabEntry> = {};
    for (const k of Object.keys(rawEntries).sort()) {
      const e = rawEntries[k];
      if (!compacted && baseEntries && entryDominatedBy(e, baseEntries[k])) continue;
      entries[k] = e;
    }
    if (Object.keys(entries).length > 0) vocabDelta[lang] = entries;
  }

  const storedLedger = extractLedgerFromReviewMeta(review.meta);
  const liveVocabCounts = computeVocabStatsFromMeta(review.meta);
  const ledger = storedLedger.ledger;
  const vocabMonthly = Object.keys(liveVocabCounts).length > 0
    ? mergeVocabMonthly(storedLedger.vocabMonthly, { [monthOf(now)]: liveVocabCounts })
    : storedLedger.vocabMonthly;

  const snapshot: DeviceSnapshot = {
    v: SYNC_FORMAT, devId, platform: opts.platform, ownDir: opts.ownDir,
    exportedAt: now, lastMergedAt: opts.lastMergedAt ?? 0,
    videos, cards: publishedCards, cardMeta: publishedCardMeta, tombstones: cleanTombstones,
    daysDev: readDaysDev(now),
    positions: { watch: getAllWatchPos(), custom: getAllCustomPos(), read: getAllReadPos(), lastWay: getAllLastWay() },
    posAt: readPosAt(),
    ...(Object.keys(readLooked).length > 0 ? { readLooked } : {}),
    ...(Object.keys(readGloss).length > 0 ? { readGloss } : {}),
    ...(keptOrphans.length > 0 ? { keptOrphans } : {}),
    ...(Object.keys(idRedirects).length > 0 ? { idRedirects } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(opts.clipPacks && Object.keys(opts.clipPacks).length > 0 ? { clipPacks: opts.clipPacks } : {}),
    ...(audioOffers ? { audioOffers } : {}),
    ...(audioHave.length > 0 ? { audioHave } : {}),
    ...(Object.keys(audioAck).length > 0 ? { audioAck } : {}),
    ...(Object.keys(vocabBase).length > 0 ? { vocabBase } : {}),
    ...(Object.keys(vocabDelta).length > 0 ? { vocabDelta } : {}),
    ...(Object.keys(ledger).length > 0 ? { ledger } : {}),
    ...(Object.keys(vocabMonthly).length > 0 ? { vocabMonthly } : {}),
  };
  return {
    snapshot, subsByHash, vocabByHash, vocabEntriesByHash,
    vocabBases: vocab.bases, vocabDeltas: vocab.deltas, vocabPeerCache: vocab.peerCache,
    localClipFiles, rawVideos, rawCards: review.cards, pendingClips,
  };
}

/** Convert a merged L1a `SyncVideoHeader` back to a storable `VideoRecord`. */
export function headerToVideoRecord(v: SyncVideoHeader, subtitleText: string, videoPath?: string): VideoRecord {
  const { srtHash: _h, bornAt: _b, updatedBy: _u, importing: _i, ...base } = v;
  const rec: VideoRecord = { ...base, subtitleText };
  if (videoPath !== undefined) rec.videoPath = videoPath;
  else delete rec.videoPath;
  return rec;
}

export const isReadableLocalVideo = (r: VideoRecord | undefined): boolean => !!r && !r.importJob && !!r.subtitleText.trim();

/** Re-run `mergeSnapshots` omitting unready rekey targets whose winning subtitle is missing locally & remotely. */
export function remergeWithoutUnreadyRekeys(
  localBundle: LocalSnapshotBundle,
  peers: DeviceSnapshot[],
  initialResult: SyncMergeResult,
  downloadedSubs: Record<string, string>,
  mergeOpts: SyncMergeOptions,
): SyncMergeResult {
  const readableLocalIds = new Set(localBundle.rawVideos.filter(isReadableLocalVideo).map(v => v.id));
  const missingTargets = new Set(
    initialResult.rekeys.map(r => r.to).filter(to => {
      if (readableLocalIds.has(to)) return false;
      const w = initialResult.snapshot.videos.find(v => v.id === to);
      return !w?.srtHash || !downloadedSubs[w.srtHash];
    }),
  );
  if (missingTargets.size === 0) return initialResult;
  const safePeers = peers.map(p => ({
    ...p,
    videos: p.videos.filter(v => !missingTargets.has(v.id)),
    cards: p.cards.filter(c => !c.videoId || !missingTargets.has(c.videoId)),
  }));
  return mergeSnapshots(localBundle.snapshot, safePeers, mergeOpts);
}

/** Validate and parse a remote/offline `DeviceSnapshot` JSON string; returns null if malformed. */
export function parsePeerSnapshot(raw: string): DeviceSnapshot | null {
  try {
    const obj = JSON.parse(raw) as Partial<DeviceSnapshot> | null;
    if (!isRecord(obj) || typeof obj.devId !== 'string' || !obj.devId || typeof obj.v !== 'number') return null;
    if (!Array.isArray(obj.videos) || !Array.isArray(obj.cards)) return null;
    const snap = obj as DeviceSnapshot;
    if ('audioHave' in snap) {
      snap.audioHave = Array.isArray(snap.audioHave)
        ? snap.audioHave.filter((x): x is string => typeof x === 'string' && !!x)
        : undefined;
    }
    if ('audioAck' in snap) {
      if (isRecord(snap.audioAck)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(snap.audioAck)) if (k && typeof v === 'string' && v) clean[k] = v;
        snap.audioAck = clean;
      } else snap.audioAck = undefined;
    }
    if ('audioOffers' in snap) {
      if (isRecord(snap.audioOffers)) {
        const clean: Record<string, SyncAudioOffer> = {};
        for (const [k, v] of Object.entries(snap.audioOffers)) {
          if (!k) continue;
          const offer = cleanSyncAudioOffer(v);
          if (offer) clean[k] = offer;
        }
        snap.audioOffers = clean;
      } else snap.audioOffers = undefined;
    }
    if ('vocabBase' in snap) {
      const clean = sanitizeVocabBaseRefs(snap.vocabBase);
      snap.vocabBase = Object.keys(clean).length > 0 ? clean : undefined;
    }
    if ('vocabDelta' in snap) {
      const clean = sanitizeVocabDeltaByLang(snap.vocabDelta);
      snap.vocabDelta = Object.keys(clean).length > 0 ? clean : undefined;
    }
    if ('ledger' in snap) {
      const clean = sanitizeLedgerDev(snap.ledger);
      snap.ledger = Object.keys(clean).length > 0 ? clean : undefined;
    }
    if ('vocabMonthly' in snap) {
      const clean = sanitizeVocabMonthly(snap.vocabMonthly);
      snap.vocabMonthly = Object.keys(clean).length > 0 ? clean : undefined;
    }
    // 听辨片段 / 停止复习的新字段：坏项当场丢弃（覆盖只有远端一张卡、不经 mergeCard 的情况；docs/relisten.md「同步」）。
    let focusDropped = 0;
    for (const c of snap.cards) if (isRecord(c)) focusDropped += sanitizeCardFocusFields(c);
    if (isRecord(snap.cardMeta)) {
      for (const m of Object.values(snap.cardMeta)) if (isRecord(m)) focusDropped += sanitizeMetaFocusFields(m);
    }
    if (focusDropped) console.warn(`[sync] ${snap.devId}: dropped ${focusDropped} malformed focus / stop field(s)`);
    for (const v of snap.videos) {
      if (v && typeof v === 'object' && 'relisten' in v) {
        const clean = sanitizeRelistenState((v as SyncVideoHeader).relisten);
        if (clean) (v as SyncVideoHeader).relisten = clean;
        else delete (v as SyncVideoHeader).relisten;
      }
    }
    return snap;
  } catch { return null; }
}
