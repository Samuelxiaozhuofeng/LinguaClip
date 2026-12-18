// 批量释放的状态机（docs/keep-audio.md §6「批量」，test-keep-audio-release.mjs 守着）：名单开始时固定，逐集独立预检 → 生成 → 校验，
// 同时只处理一集；可取消排队 / 全部取消、只重试失败；确认只处理点名且仍「可试听 · 等待确认」的集，逐集各自复核；
// 确认途中也能取消（逐集执行前看一眼），某集复核出错只算那一集失败。多音轨的集按默认轨处理并注明（要换轨走单集对话框）。
// 同一集不会并行准备，已移走 / 外部 / 跳过的集不会再进队列，令牌一次性：不重复生成副本、不多次尝试移走同一原片。
import { SKIP_CODES, type KeepPreflight } from './keepAudioPreflight';
import { confirmRelease, prepareRelease, preflightRelease, recheckExternal, switchToManual, type ReleaseDeps } from './keepAudioRelease';

export type BatchState = 'queued' | 'preparing' | 'verifying' | 'ready' | 'confirming' | 'external' | 'trashed' | 'moved' | 'skipped' | 'failed' | 'cancelled';

export interface BatchItem {
  id: string;
  title: string;
  state: BatchState;
  why?: string;              // 跳过 / 失败的原因（阻塞码、失败码或错误文字）
  progress?: [number, number];
  pf?: KeepPreflight;
  token?: string;
  path?: string;             // 外部文件：等用户手动移走的完整路径
  actualBytes?: number;
  covered?: number;
  multiTrack?: { track: number; count: number }; // 原片有多条音轨：这次按哪一条（默认轨）
  prepared: number;          // 这一批里真正跑过几次生成（测试用：同一集不重复生成）
  trashTries: number;        // 尝试移走几次（≤ 1 次 / 每张令牌）
}

export interface Batch {
  items(): BatchItem[];
  run(): Promise<void>;
  cancel(id: string): void;
  cancelAll(): void;
  retryFailed(): Promise<void>;
  confirm(ids: readonly string[]): Promise<void>;
  manual(id: string): void;
  recheck(id: string): Promise<void>;
  readyIds(): string[];
}

export function createBatch(list: readonly { id: string; title: string }[], deps: ReleaseDeps, onChange: () => void = () => {}): Batch {
  const seen = new Set<string>();
  const items: BatchItem[] = [];
  for (const x of list) {
    if (seen.has(x.id)) continue; // 名单去重：同一集只出现一次
    seen.add(x.id);
    items.push({ id: x.id, title: x.title, state: 'queued', prepared: 0, trashTries: 0 });
  }
  let running: Promise<void> | null = null;
  let current: { id: string; ctl: AbortController } | null = null;
  let confirming: Set<string> | null = null; // 正在确认的名单（确认途中取消用）
  const set = (it: BatchItem, patch: Partial<BatchItem>) => { Object.assign(it, patch); onChange(); };

  async function one(it: BatchItem) {
    const ctl = new AbortController();
    current = { id: it.id, ctl };
    set(it, { state: 'preparing', why: undefined, progress: undefined });
    try {
      // 逐集执行前再核实一次（预检就是那次核实）。
      const pf = await preflightRelease(it.id, deps);
      if (ctl.signal.aborted) { set(it, { state: 'cancelled' }); return; }
      if (pf.status === 'done') { set(it, { state: 'skipped', why: 'done', pf }); return; }
      if (pf.status !== 'ready') {
        const codes = pf.blockers.map(b => b.code);
        set(it, { state: codes.every(c => SKIP_CODES.includes(c)) ? 'skipped' : 'failed', why: codes.join(','), pf });
        return;
      }
      it.prepared++;
      const r = await prepareRelease(pf, deps, {
        signal: ctl.signal,
        onProgress: (d, n) => set(it, { progress: [d, n] }),
        onVerifying: () => set(it, { state: 'verifying' }),
      });
      const multi = pf.tracks.length > 1 && pf.track !== null ? { multiTrack: { track: pf.track, count: pf.tracks.length } } : {};
      if (r.status === 'ready') set(it, { state: 'ready', token: r.token, pf: r.pf, actualBytes: r.actualBytes, covered: r.covered, ...multi });
      else if (r.status === 'cancelled') set(it, { state: 'cancelled' });
      else if (r.status === 'skipped') set(it, { state: 'skipped', why: r.reason });
      else if (r.status === 'blocked') set(it, { state: 'failed', why: r.pf.blockers.map(b => b.code).join(',') });
      else set(it, { state: 'failed', why: r.err ? `${r.code}: ${r.err}` : r.code });
    } catch (e) {
      set(it, { state: 'failed', why: e instanceof Error ? e.message : String(e) });
    } finally {
      current = null;
    }
  }

  async function loop() {
    for (;;) {
      const next = items.find(i => i.state === 'queued');
      if (!next) return;
      await one(next);
    }
  }

  const run = () => {
    if (!running) running = loop().finally(() => { running = null; onChange(); });
    return running;
  };

  return {
    items: () => items.map(i => ({ ...i })),
    run,
    cancel(id) {
      const it = items.find(i => i.id === id);
      if (!it) return;
      // 排队中、或已就绪等确认（含确认途中还没轮到的）：直接取消，令牌丢掉；正在生成的那集立刻停。
      if (it.state === 'queued' || it.state === 'ready') set(it, { state: 'cancelled', token: undefined });
      else if (current?.id === id) current.ctl.abort();
    },
    cancelAll() {
      for (const it of items) {
        if (it.state === 'queued' || (it.state === 'ready' && confirming?.has(it.id))) Object.assign(it, { state: 'cancelled', token: undefined });
      }
      current?.ctl.abort();
      onChange();
    },
    async retryFailed() {
      for (const it of items) if (it.state === 'failed') { it.state = 'queued'; it.why = undefined; }
      onChange();
      await run();
    },
    async confirm(ids) {
      if (confirming) return; // 重复点击：第二次什么都不做
      const want = new Set(ids);
      confirming = want;
      try {
        for (const it of items) {
          // 逐集执行前再看一眼：途中被取消（state 已不是 ready）就跳过。
          if (!want.has(it.id) || it.state !== 'ready' || !it.token) continue;
          const token = it.token;
          set(it, { state: 'confirming', token: undefined });
          it.trashTries++;
          try {
            const r = await confirmRelease(token, deps);
            if (r.status === 'trashed') set(it, { state: 'trashed' });
            else if (r.status === 'external') set(it, { state: 'external', path: r.path });
            else if (r.status === 'stale') set(it, { state: 'failed', why: `stale: ${r.why}` });
            else if (r.status === 'trashFailed') set(it, { state: 'failed', why: `trash: ${r.err}` });
            else set(it, { state: 'failed', why: 'noToken' });
          } catch (e) {
            set(it, { state: 'failed', why: e instanceof Error ? e.message : String(e) });
          }
        }
      } finally {
        confirming = null;
        onChange();
      }
    },
    manual(id) {
      const it = items.find(i => i.id === id);
      if (!it || !it.pf?.path || !(it.state === 'failed' || it.state === 'ready')) return;
      if (switchToManual(id, deps)) set(it, { state: 'external', path: it.pf.path, token: undefined });
    },
    async recheck(id) {
      const it = items.find(i => i.id === id);
      if (!it || it.state !== 'external' || !it.path) return;
      const r = await recheckExternal(id, it.path, deps);
      if (r.status === 'released') set(it, { state: 'moved' });
      else set(it, { why: r.status === 'failed' ? r.err : r.status });
    },
    readyIds: () => items.filter(i => i.state === 'ready').map(i => i.id),
  };
}
