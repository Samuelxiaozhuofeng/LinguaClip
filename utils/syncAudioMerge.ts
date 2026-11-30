// 同步合并时的压缩音频中转（audioOffers / audioHave / audioAck）与过期清理裁决
import { isHttpUrl, sortObj } from './syncRekey';
import {
  AUDIO_ACTIVE_ANDROID_WINDOW_MS, AUDIO_OFFER_TTL_MS,
  type DeviceSnapshot, type MergeOptions, type RemoteAudioOffer, type SyncAudioOffer, type SyncVideoHeader,
} from './syncTypes';

export interface AudioRelayMergeInput {
  local: DeviceSnapshot;
  validPeers: DeviceSnapshot[];
  mergedVideosMap: Map<string, SyncVideoHeader>;
  opts: Pick<MergeOptions, 'now' | 'localPlatform' | 'localAudioHave' | 'peersIncomplete'>;
  newerFormat: boolean;
  resolveId: (id: string) => string;
}

export interface AudioRelayMergeResult {
  localAudioOffers: Record<string, SyncAudioOffer>;
  localAudioHaveOut: string[];
  localAudioAck: Record<string, string>;
  availableAudioOffers: RemoteAudioOffer[];
  staleAudioVideoIds: string[];
  deliveredAudioIds: string[];
}

/** Validate and normalize a single `SyncAudioOffer` record from local/remote snapshots. */
export function cleanSyncAudioOffer(o: unknown): SyncAudioOffer | null {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const x = o as Record<string, unknown>;
  if (
    typeof x.file !== 'string' || !x.file ||
    typeof x.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(x.sha256) ||
    typeof x.bytes !== 'number' || !Number.isFinite(x.bytes) || x.bytes < 0 ||
    typeof x.durSec !== 'number' || !Number.isFinite(x.durSec) || x.durSec < 0 ||
    typeof x.createdAt !== 'number' || !Number.isFinite(x.createdAt)
  ) return null;
  return {
    file: x.file, sha256: x.sha256, bytes: x.bytes, durSec: x.durSec, createdAt: x.createdAt,
    ...(typeof x.offerId === 'string' && x.offerId ? { offerId: x.offerId } : {}),
  };
}

const safeIds = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);
const safeObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v as Record<string, unknown>) : []);

/** Merge L2b compressed audio offers, delivery ACKs, and stale cloud offer cleanup. */
export function mergeAudioRelay({
  local, validPeers, mergedVideosMap, opts, newerFormat, resolveId,
}: AudioRelayMergeInput): AudioRelayMergeResult {
  const androidPeers = validPeers.filter(p => p.platform === 'android');
  const peerAudioHave = new Map(androidPeers.map(p => [p.devId, new Set(safeIds(p.audioHave).map(resolveId))]));
  const peerAudioAck = new Map<string, Map<string, string>>();
  for (const p of androidPeers) {
    if (p.audioAck && typeof p.audioAck === 'object' && !Array.isArray(p.audioAck)) {
      const m = new Map<string, string>();
      for (const [k, val] of Object.entries(p.audioAck)) if (k && typeof val === 'string' && val) m.set(resolveId(k), val);
      peerAudioAck.set(p.devId, m);
    }
  }
  const activeAndroidPeers = androidPeers.filter(p => Math.max(p.exportedAt, p.lastMergedAt) >= opts.now - AUDIO_ACTIVE_ANDROID_WINDOW_MS);
  const peerAcked = (p: DeviceSnapshot, vid: string, offer: SyncAudioOffer) => {
    const ackMap = peerAudioAck.get(p.devId);
    return offer.offerId && ackMap
      ? ackMap.get(vid) === offer.offerId
      : peerAudioHave.get(p.devId)!.has(vid) && Math.max(p.exportedAt, p.lastMergedAt) > offer.createdAt;
  };

  const localAudioOffers: Record<string, SyncAudioOffer> = {}, staleAudioVideoIds: string[] = [], pendingOfferVids = new Set<string>();
  for (const [rawVid, rawOffer] of safeObj(local.audioOffers)) {
    const offer = cleanSyncAudioOffer(rawOffer);
    if (!rawVid || !offer) continue;
    localAudioOffers[rawVid] = offer;
    const vid = resolveId(rawVid);
    if (!mergedVideosMap.has(vid) || opts.now - offer.createdAt > AUDIO_OFFER_TTL_MS ||
      (!opts.peersIncomplete && !newerFormat && activeAndroidPeers.length > 0 && activeAndroidPeers.every(p => peerAcked(p, vid, offer)))) {
      staleAudioVideoIds.push(rawVid);
    } else pendingOfferVids.add(vid);
  }
  staleAudioVideoIds.sort();

  const deliveredSet = new Set<string>();
  for (const s of peerAudioHave.values()) for (const vid of s) if (mergedVideosMap.has(vid) && !pendingOfferVids.has(vid)) deliveredSet.add(vid);
  const deliveredAudioIds = Array.from(deliveredSet).sort();

  const localAudioHaveSet = new Set(
    Array.from(opts.localAudioHave ?? safeIds(local.audioHave)).filter((x): x is string => typeof x === 'string' && !!x).map(resolveId),
  );
  const localAudioAck: Record<string, string> = {}, bestOffers = new Map<string, RemoteAudioOffer>();
  if (opts.localPlatform === 'android') {
    for (const [k, val] of safeObj(local.audioAck)) {
      const vid = resolveId(k);
      if (k && typeof val === 'string' && val && mergedVideosMap.has(vid) && localAudioHaveSet.has(vid)) localAudioAck[vid] = val;
    }
    for (const p of validPeers) {
      for (const [rawVid, rawOffer] of safeObj(p.audioOffers)) {
        const offer = cleanSyncAudioOffer(rawOffer);
        if (!rawVid || !offer) continue;
        const vid = resolveId(rawVid), v = mergedVideosMap.get(vid);
        if (!v || v.podcast || isHttpUrl(v.videoPath)) continue;
        const cand: RemoteAudioOffer = { ...offer, videoId: vid, fromDevId: p.devId }, prev = bestOffers.get(vid);
        if (!prev || cand.createdAt > prev.createdAt || (cand.createdAt === prev.createdAt && cand.fromDevId < prev.fromDevId)) bestOffers.set(vid, cand);
      }
    }
  }
  const availableAudioOffers: RemoteAudioOffer[] = [];
  for (const cand of bestOffers.values()) {
    if (localAudioHaveSet.has(cand.videoId)) { if (cand.offerId) localAudioAck[cand.videoId] = cand.offerId; }
    else availableAudioOffers.push(cand);
  }
  availableAudioOffers.sort((a, b) => (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0));
  const localAudioHaveOut = Array.from(new Set(safeIds(local.audioHave).map(resolveId))).sort();

  return {
    localAudioOffers: sortObj(localAudioOffers),
    localAudioHaveOut,
    localAudioAck: sortObj(localAudioAck),
    availableAudioOffers,
    staleAudioVideoIds,
    deliveredAudioIds,
  };
}
