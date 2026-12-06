// Browser dev mock for local Yomitan dictionary management, lookup, and frequency batch IPC commands.
import { emit } from '@tauri-apps/api/event';
import { Args, UNHANDLED, proxyFetch as fetch } from './helpers';
import { mock } from './state';

let dictFixture: Args | null = null;
const fixture = async (): Promise<Args> => (dictFixture ??= await (await fetch('/dev/fixtures/dict-sample.json')).json());

const dictJob = async (stages: ('download' | 'import')[]) => {
  for (const stage of stages) {
    for (let pct = 0; pct < 100; pct += 25) {
      await emit('dict-import-progress', { stage, pct });
      await new Promise(r => setTimeout(r, 250));
    }
  }
  const fail = mock.dictFail;
  mock.dictFail = null;
  if (fail) throw fail;
};

const addDict = (d: Args) => {
  const order = Math.max(-1, ...mock.localDicts.map(x => x.order)) + 1;
  mock.localDicts = [...mock.localDicts, { ...d, id: `${d.id}-${Date.now()}`, order, enabled: true }];
  return mock.localDicts;
};

// A mock book reads its rows from the fixture book of the same language.
const rowsFor = (fx: Args, id: string) => {
  const d = mock.localDicts.find(x => x.id === id);
  const src = fx.dicts.find((x: Args) => x.lang === d?.lang);
  return src ? { rows: fx.rows[src.id] as unknown[][], tags: fx.tags[src.id] as Args } : null;
};

const dictList = () => [...mock.localDicts].sort((a, b) => a.order - b.order);

export async function handleDict(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'dict_list':
      return dictList();
    case 'dict_check': {
      const fx = await fixture();
      const d = fx.dicts.find((x: Args) => args.path.includes(x.title)) ?? fx.dicts[1];
      return { title: d.title, revision: d.revision, same: mock.localDicts.find(x => x.title === d.title) ?? null };
    }
    case 'dict_import': {
      const fx = await fixture();
      await dictJob(['import']);
      const d = fx.dicts.find((x: Args) => args.path.includes(x.title)) ?? fx.dicts[1];
      if (args.replace) mock.localDicts = mock.localDicts.filter(x => x.id !== args.replace);
      return addDict({ ...d, downloadUrl: null, lang: args.path.includes('nolang') ? null : d.lang });
    }
    case 'dict_download': {
      const fx = await fixture();
      await dictJob(['download', 'import']);
      const url: string = args.urls[0];
      const title = /\/([^/]+?)(?:-yomitan)?\.zip$/.exec(url)?.[1] ?? 'download';
      const lang = /dict\/(\w\w)\//.exec(url)?.[1] ?? 'ja';
      const like = fx.dicts.find((x: Args) => x.lang === lang);
      return addDict({ ...like, id: `mock-${title}`, title, downloadUrl: url, bytes: like.bytes });
    }
    case 'dict_update':
      mock.localDicts = mock.localDicts.map(d => (d.id !== args.id ? d : {
        ...d, ...(args.enabled != null && { enabled: args.enabled }), ...(args.lang != null && { lang: args.lang }),
      }));
      return dictList();
    case 'dict_move': {
      const list = dictList();
      const at = list.findIndex(d => d.id === args.id), to = at + args.dirStep;
      if (at >= 0 && to >= 0 && to < list.length) [list[at], list[to]] = [list[to], list[at]];
      mock.localDicts = list.map((d, i) => ({ ...d, order: i }));
      return mock.localDicts;
    }
    case 'dict_remove':
      mock.localDicts = mock.localDicts.filter(d => d.id !== args.id);
      return dictList();
    case 'dict_lookup': {
      const fx = await fixture();
      const keys = new Set(args.keys as string[]);
      return (args.ids as string[]).flatMap(id => {
        const d = mock.localDicts.find(x => x.id === id);
        const src = rowsFor(fx, id);
        const rows = src?.rows.filter(r => keys.has(r[0] as string) || keys.has(r[1] as string)) ?? [];
        const meta = Array.isArray(d?.meta)
          ? (d.meta as unknown[]).filter(m => Array.isArray(m) ? keys.has(String(m[0])) : keys.has(String((m as Args)?.k ?? (m as Args)?.key ?? '')))
          : [];
        if (!rows.length && !meta.length) return [];
        const used = new Set(rows.flatMap(r => `${r[2] ?? ''} ${r[7] ?? ''}`.split(/\s+/)));
        const tags = src ? Object.fromEntries(Object.entries(src.tags).filter(([k]) => used.has(k))) : {};
        return [{ id, rows, tags, ...(meta.length ? { meta } : {}) }];
      });
    }
    case 'dict_freq_batch': {
      const langMap = mock.dictFreq[String(args.lang ?? '')] ?? {};
      const out: Record<string, unknown[]> = {};
      for (const k of (args.keys ?? []) as string[]) {
        const val = langMap[k];
        if (Array.isArray(val)) out[k] = val;
        else if (typeof val === 'number') out[k] = [{ dict: 'mock', mode: 'freq', data: val }];
      }
      return out;
    }
    default:
      return UNHANDLED;
  }
}
