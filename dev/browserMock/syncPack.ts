// Browser dev mock for offline sync merge-pack read/write/unpack and cache file rekeying IPC commands.
import {
  Args,
  OWN,
  SYNC_CLIPS_KEY,
  SYNC_PACKS_KEY,
  SyncPack,
  UNHANDLED,
  VALID_ID,
  VALID_PIC_NAME,
  VALID_SHA,
  cache,
  loadObj,
  mockPicUrlOf,
  proxyFetch as fetch,
  saveObj,
  stamp,
} from './helpers';
import { checkClipName } from './sync';

const REKEY_KINDS = ['words', 'cloze', 'breakdown', 'segments', 'levels', 'trans', 'keywords', 'phrases', 'topics'];

export async function handleSyncPack(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'sync_write_merge_pack': {
      const dest = args.dest ? String(args.dest) : `${OWN}/tmp/exports/mock-${Date.now()}/LinguaClip-sync-${stamp(new Date(), false)}.zip`;
      const subs: [string, string][] = [];
      const seenSub = new Set<string>();
      for (const [hash, srt] of (args.subs ?? []) as [string, string][]) {
        if (!VALID_SHA.test(hash)) throw `sync:invalid_path:subs/${hash}.srt.gz`;
        if (!seenSub.has(hash)) { seenSub.add(hash); subs.push([hash, String(srt)]); }
      }
      const vocab: [string, string][] = [];
      const seenVocab = new Set<string>();
      for (const [hash, json] of (args.vocab ?? []) as [string, string][]) {
        if (!VALID_SHA.test(hash)) throw `sync:invalid_path:vocab/${hash}.json.gz`;
        if (!seenVocab.has(hash)) { seenVocab.add(hash); vocab.push([hash, String(json)]); }
      }
      const localClips = loadObj<Record<string, string>>(SYNC_CLIPS_KEY);
      const clips: Record<string, string> = {};
      for (const name of new Set<string>(args.clipFiles ?? [])) {
        checkClipName(name);
        if (name in localClips) clips[name] = localClips[name];
      }
      const pictureManifests: [string, string][] = [];
      if (Array.isArray(args.pictureManifest) && args.pictureManifest.length === 2) {
        const [devId, json] = args.pictureManifest as [string, string];
        if (!VALID_ID.test(String(devId))) throw `sync:invalid_path:pictures/${devId}.json`;
        pictureManifests.push([String(devId), String(json)]);
      }
      const pictureImages: [string, string][] = [];
      for (const name of new Set<string>(args.pictureFiles ?? [])) {
        if (!VALID_PIC_NAME.test(name)) throw `sync:invalid_path:pictures/${name}`;
        const url = mockPicUrlOf(name);
        if (!url) continue;
        const res = await fetch(url);
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        pictureImages.push([name, btoa(bin)]);
      }
      const packs = loadObj<Record<string, SyncPack>>(SYNC_PACKS_KEY);
      packs[dest] = {
        snapshotJson: String(args.snapshotJson ?? ''), subs, clips,
        ...(vocab.length ? { vocab } : {}),
        ...(pictureManifests.length ? { pictureManifests } : {}),
        ...(pictureImages.length ? { pictureImages } : {}),
      };
      saveObj(SYNC_PACKS_KEY, packs);
      return dest;
    }
    case 'sync_write_merge_json': {
      const dest = args.dest ? String(args.dest) : `${OWN}/tmp/exports/mock-${Date.now()}/LinguaClip-sync-${stamp(new Date(), false)}.json`;
      const jsonPacks = loadObj<Record<string, string>>('__mock_sync_json_packs');
      jsonPacks[dest] = String(args.content ?? '');
      saveObj('__mock_sync_json_packs', jsonPacks);
      return dest;
    }
    case 'sync_read_merge_pack': {
      const pack = loadObj<Record<string, SyncPack>>(SYNC_PACKS_KEY)[String(args.path ?? '')];
      if (!pack) throw 'sync:io:not found';
      if (typeof pack.snapshotJson !== 'string') throw 'sync:corrupt:missing_sync_json';
      const pictureImageNames = (pack.pictureImages ?? []).map(([n]) => n);
      return {
        snapshotJson: pack.snapshotJson, subs: pack.subs ?? [], clipNames: Object.keys(pack.clips ?? {}),
        ...(pack.vocab?.length ? { vocab: pack.vocab } : {}),
        ...(pack.pictureManifests?.length ? { pictureManifests: pack.pictureManifests } : {}),
        ...(pictureImageNames.length ? { pictureImageNames } : {}),
      };
    }
    case 'sync_read_merge_pack_picture': {
      const imageName = String(args.imageName ?? '');
      if (!VALID_PIC_NAME.test(imageName)) throw `sync:invalid_path:pictures/${imageName}`;
      const pack = loadObj<Record<string, SyncPack>>(SYNC_PACKS_KEY)[String(args.path ?? '')];
      if (!pack) throw 'sync:io:not found';
      const hit = (pack.pictureImages ?? []).find(([n]) => n === imageName);
      return hit ? hit[1] : null;
    }
    case 'sync_unpack_merge_pack': {
      const pack = loadObj<Record<string, SyncPack>>(SYNC_PACKS_KEY)[String(args.path ?? '')];
      if (!pack) throw 'sync:io:not found';
      const wanted = new Set<string>();
      for (const n of (args.wantedFiles ?? []) as string[]) { checkClipName(n); wanted.add(n); }
      if (!wanted.size) return [];
      const localClips = loadObj<Record<string, string>>(SYNC_CLIPS_KEY);
      const extracted: string[] = [];
      for (const [name, body] of Object.entries(pack.clips ?? {})) {
        if (wanted.has(name) && typeof body === 'string') { localClips[name] = body; extracted.push(name); }
      }
      saveObj(SYNC_CLIPS_KEY, localClips);
      return extracted;
    }
    case 'sync_rekey_files': {
      const fromId = String(args.fromId ?? ''), toId = String(args.toId ?? '');
      if (!VALID_ID.test(fromId) || !VALID_ID.test(toId)) throw 'sync:invalid_id';
      if (fromId === toId) return { moved: 0, mediaPaths: [] };
      let moved = 0;
      for (const kind of REKEY_KINDS) {
        const src = `${OWN}/${fromId}.${kind}.json`, dst = `${OWN}/${toId}.${kind}.json`;
        if (cache.has(src) && !cache.has(dst)) { cache.set(dst, cache.get(src)!); cache.delete(src); moved++; }
      }
      return { moved, mediaPaths: [] };
    }
    default:
      return UNHANDLED;
  }
}
