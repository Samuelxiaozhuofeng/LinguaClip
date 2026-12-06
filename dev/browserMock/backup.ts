// Browser dev mock for local backup zip creation, staging, listing, reading, unpacking, and cleanup.
import {
  Args,
  BACKUPS,
  OWN,
  UNHANDLED,
  VALID_PIC_NAME,
  cache,
  inBackups,
  mockPicUrlOf,
  readZip,
  saveMockPic,
  setZips,
  stamp,
  zips,
} from './helpers';

export async function handleBackup(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'backup_write': {
      const name = `LinguaClip-${args.kind}-${stamp(new Date(), args.kind === 'pre')}.zip`;
      const path = args.dest ?? `${BACKUPS}/${name}`;
      const files: Record<string, string> = {};
      if (args.files) {
        for (const [k, v] of cache) files[`files/${k.slice(OWN.length + 1)}`] = v;
        const imgNames: string[] = Array.isArray(args.images)
          ? args.images
          : (() => {
              try {
                const parsed = JSON.parse(String(args.data ?? '{}'));
                return Array.isArray(parsed?.videos)
                  ? parsed.videos
                      .filter((v: any) => v && (v.mediaKind === 'image' || /^img-[a-z]{2,}-.+/.test(String(v.id ?? ''))))
                      .map((v: any) => v.picture?.image)
                      .filter((n: unknown): n is string => typeof n === 'string')
                  : [];
              } catch { return []; }
            })();
        for (const imgName of new Set(imgNames)) {
          if (!VALID_PIC_NAME.test(imgName)) continue;
          const url = mockPicUrlOf(imgName);
          if (url) files[`files/images/${imgName}`] = url;
        }
      }
      setZips({ ...zips(), [path]: { manifest: args.manifest, data: args.data, files } });
      return path;
    }
    case 'backup_stage': {
      const z = zips()[args.path];
      if (!z) throw 'missing:backup';
      setZips({ ...zips(), [`${BACKUPS}/restore-staged.zip`]: z });
      return `${BACKUPS}/restore-staged.zip`;
    }
    case 'backup_list':
      return Object.entries(zips())
        .filter(([p]) => inBackups(p) && !p.endsWith('/restore-staged.zip'))
        .flatMap(([path, z]) => { try { return [{ path, manifest: z.manifest, at: JSON.parse(z.manifest).createdAt as number }]; } catch { return []; } })
        .sort((a, b) => b.at - a.at)
        .map(({ path, manifest }) => ({ path, manifest }));
    case 'backup_read': {
      const z = readZip(args.path);
      return { manifest: z.manifest, data: z.data };
    }
    case 'backup_unpack': {
      const fail = sessionStorage.getItem('__mock_unpack_fail');
      if (fail) throw fail;
      const allFiles = Object.entries(readZip(args.path).files ?? {});
      const cacheFiles = allFiles.filter(([k]) => /^files\/[\w-]+\.\w+\.json$/.test(k));
      for (const [k, v] of cacheFiles) cache.set(`${OWN}/${k.slice(6)}`, v);
      const imgFiles = allFiles.filter(([k]) => /^files\/images\/[0-9a-f]{32}\.jpg$/.test(k));
      for (const [k, v] of imgFiles) saveMockPic(k.slice('files/images/'.length), v);
      return cacheFiles.length + imgFiles.length;
    }
    case 'backup_kept_clips': {
      const ours = /\/(LinguaClip-(auto|pre)-[^/]*\.zip|restore-staged\.zip)$/; // anything else in backups/ is ignored
      const all = Object.entries(zips()).filter(([p]) => inBackups(p) && ours.test(p));
      try {
        return [...new Set(all.flatMap(([, z]) => JSON.parse(z.manifest).clips as string[]))];
      } catch { return null; }
    }
    case 'backup_remove': {
      const z = zips();
      for (const n of args.names as string[]) delete z[`${BACKUPS}/${n}`];
      setZips(z);
      return null;
    }
    default:
      return UNHANDLED;
  }
}
