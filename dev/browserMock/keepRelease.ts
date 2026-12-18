// Browser dev mock for releasing an original (src-tauri/src/keep_audio_grant.rs / keep_audio.rs presence, docs/keep-audio.md §6):
// keep_audio_authorize hands out a one-time grant bound to path + identity + plan digest that lives `__MOCK__.keepAudio.grantTtlMs`;
// keep_audio_trash(grant, digest) takes it out (a second use = keep:grant none), refuses expired / other digests, then "moves" the
// file (it joins __MOCK__.gone; no real file is touched; `keepAudio.trashDelayMs` slows it down). `keepAudio.trash` injects 'fail' (the Trash refuses) / 'replaced' (keep:ident).
// keep_audio_presence answers present / absent / unknown (`keepAudio.presence` overrides per path).
import { Args, OWN, UNHANDLED } from './helpers';
import { mock } from './state';

interface Grant { path: string; digest: string; until: number }
const grants = new Map<string, Grant>();
let seq = 0;

const ownFile = (path: string) => {
  const w = mock.keepAudio.where[path] ?? {};
  if (w.isSymlink === true) throw 'keep:symlink';
  if (w.inOwn === false || !path.startsWith(`${OWN}/`)) throw 'keep:outside';
  if (w.nlink !== undefined && w.nlink !== 1) throw 'keep:hardlink';
};

export async function handleKeepRelease(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'keep_audio_authorize': {
      const path = String(args.path);
      if (mock.gone.includes(path)) throw 'missing:video';
      ownFile(path);
      const id = `grant-${++seq}`;
      grants.set(id, { path, digest: String(args.digest), until: Date.now() + mock.keepAudio.grantTtlMs });
      return id;
    }
    case 'keep_audio_trash': {
      const g = grants.get(String(args.grant));
      grants.delete(String(args.grant));
      if (!g) throw 'keep:grant none';
      if (Date.now() > g.until) throw 'keep:grant expired';
      if (g.digest !== String(args.digest)) throw 'keep:grant digest';
      if (mock.keepAudio.trashDelayMs) await new Promise(r => setTimeout(r, mock.keepAudio.trashDelayMs));
      if (mock.gone.includes(g.path)) throw 'missing:video';
      if (mock.keepAudio.trash === 'fail') throw 'no recycle bin on this drive';
      if (mock.keepAudio.trash === 'replaced') throw 'keep:ident';
      ownFile(g.path);
      mock.gone.push(g.path);
      return null;
    }
    case 'keep_audio_presence': {
      const path = String(args.path);
      return mock.keepAudio.presence[path] ?? (mock.gone.includes(path) ? 'absent' : 'present');
    }
    default:
      return UNHANDLED;
  }
}
