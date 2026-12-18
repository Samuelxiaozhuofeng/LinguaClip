// 单集保留原声构建流水线（docs/keep-audio.md §4，不含界面、不移原片）：读记录 / 字幕 / 标记 / 卡片 → 覆盖计划 → 探测原片 → 逐段切、验、发布（按 cutKey 复用）→ 全部通过后一次写清单；任务日志记 phase。全局一次只跑一集。
import { parseSRT } from './srtParser';
import { sha256Hex, srtHash } from './syncClock';
import { KEEP_CUT_RECIPE } from './keepAudioArgs';
import { planKeepAudio, type KeepPlan } from './keepAudioPlan';
import { requestsOf } from './keepAudioCover';
import { keepRowId, KEEP_DATA_V, segOfLine, type KeepAudioRow, type KeepLine, type KeepSeg } from './keepAudioPure';
import { sameIdent, type KeepCommit, type KeepCut, type KeepIdent, type KeepProbe, type KeepVerify } from './keepAudioTypes';
import { setKeepJob, type KeepJob } from './keepAudioJobs';
import type { KeepLoad } from './keepAudioStore';
import type { WatchMark } from './watchMarksPure';
import type { ReviewCard } from './reviewSchedule';
import { visualCost, visualKeys, visualRequests, type KeepVisual, type KeepVisualItem, type KeepVisualMode } from './keepVisual';

export interface KeepBuildDeps {
  getRecord(id: string): Promise<{ id: string; videoPath?: string; subtitleText?: string } | null>;
  loadMarks(id: string): Promise<{ status: string; marks: WatchMark[] }>;
  cardsFor(id: string): Promise<ReviewCard[]>;
  loadKeep(id: string): Promise<KeepLoad>;
  writeKeep(row: KeepAudioRow, expectUpdatedAt: number | null): Promise<KeepAudioRow>;
  readJob(id: string): KeepJob | undefined;
  setJob(id: string, job: KeepJob): void;
  probe(path: string): Promise<KeepProbe>;
  cut(src: string, track: number, from: number, to: number, ident: KeepIdent): Promise<KeepCut>;
  cancel(): Promise<void>;
  verify(file: string, expectDur: number): Promise<KeepVerify>;
  commit(part: string, sha256: string): Promise<KeepCommit>;
  cleanParts(): Promise<number>;
  now(): number;
  // 保留画面（§4.1）：不给 = 只留声音。
  visualMode?(): KeepVisualMode;
  keptHere?(): Promise<ReadonlyMap<string, number>>; // kept-audio/ 里此刻的文件名 → 大小（哪些画面已在本机，可省空间用）
  visualMake?(src: string, ident: KeepIdent, kind: KeepVisual['mode'], track: number, from: number, to: number, key: string): Promise<{ file: string; bytes: number }>;
}

export type KeepFailCode =
  | 'noRecord' | 'noMedia' | 'marksUnknown' | 'keepUnknown' | 'jobsUnknown' | 'notFile' | 'noAudio' | 'noDuration' | 'badTrack'
  | 'ident' | 'swapped' | 'cut' | 'write' | 'visual';

export interface KeepSegFailure { from: number; to: number; lines: { start: number; text: string }[]; err: string }

export type KeepBuildResult =
  // plan = 开工时读到的引用算出的计划；reqs = 开工时的规范化引用请求（utils/keepAudioCover.ts requestsOf）：释放签发 / 确认前与最新引用比。
  | { status: 'built'; row: KeepAudioRow; plan: KeepPlan; planId: string; reused: number; reqs: string[] }
  | { status: 'skipped'; reason: 'nothing' | 'noSaving'; plan: KeepPlan }
  | { status: 'cancelled' }
  | { status: 'failed'; code: KeepFailCode; err?: string; failures?: KeepSegFailure[]; plan?: KeepPlan };

export const keepCutKey = (head: string, track: number, from: number, to: number) =>
  sha256Hex(`${head}|${track}|${from.toFixed(3)}|${to.toFixed(3)}|${KEEP_CUT_RECIPE}`);

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

class Cancelled extends Error {}

let chain: Promise<unknown> = Promise.resolve();

/** 和构建排同一个队（同时只有一个 ffmpeg / 一个 .part）：重新关联切比对窗口也走这里。 */
export function keepExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn);
  chain = run.catch(() => undefined);
  return run;
}

// 并发 1：所有集排队；opts.track 不给就用默认音轨（没有标默认的取第一条）。force：不省空间也照建。
export function buildKeepAudio(
  videoId: string,
  deps: KeepBuildDeps,
  opts: { signal?: AbortSignal; track?: number; force?: boolean; onProgress?: (done: number, total: number) => void } = {},
): Promise<KeepBuildResult> {
  return keepExclusive(() => runBuild(videoId, deps, opts));
}

async function runBuild(
  videoId: string,
  deps: KeepBuildDeps,
  opts: { signal?: AbortSignal; track?: number; force?: boolean; onProgress?: (done: number, total: number) => void },
): Promise<KeepBuildResult> {
  const { signal } = opts;
  let job: KeepJob | null = null;
  const log = (patch: Partial<KeepJob>) => {
    job = { ...(job ?? { phase: 'cutting', planId: '', at: 0 }), ...patch, at: deps.now() };
    deps.setJob(videoId, job);
  };
  // 失败路径上日志再写不进去（本机存储坏）只记控制台，不盖掉真正的失败原因。
  const safeLog = (patch: Partial<KeepJob>) => { try { log(patch); } catch (e) { console.error('[keepAudio] job log:', e); } };
  const fail = (code: KeepFailCode, err?: string, extra: Partial<Extract<KeepBuildResult, { status: 'failed' }>> = {}): KeepBuildResult => {
    if (job) safeLog({ phase: 'failed', err: err ? `${code}: ${err}` : code });
    return { status: 'failed', code, ...(err ? { err } : {}), ...extra };
  };
  const check = () => { if (signal?.aborted) throw new Cancelled(); };
  // 取消时立刻停掉正在跑的 ffmpeg（它的 .part 由原生端删掉）。
  const onAbort = () => { deps.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    let prevJob: KeepJob | undefined;
    try { prevJob = deps.readJob(videoId); } catch (e) { return fail('jobsUnknown', msg(e)); }
    check();
    const rec = await deps.getRecord(videoId);
    if (!rec) return fail('noRecord');
    if (!rec.videoPath) return fail('noMedia');
    const marks = await deps.loadMarks(videoId);
    if (marks.status !== 'ok') return fail('marksUnknown', marks.status);
    const cards = (await deps.cardsFor(videoId)).filter(c => c.videoId === videoId);
    const prev = await deps.loadKeep(videoId);
    if (prev.status === 'unknown') return fail('keepUnknown', prev.why);
    const prevRow = prev.status === 'ok' ? prev.row : null;

    check();
    const first = await deps.probe(rec.videoPath);
    if (!first.isFile) return fail('notFile');
    if (!first.tracks.length) return fail('noAudio');
    if (!(first.dur && first.dur > 0)) return fail('noDuration');
    const track = opts.track ?? (first.tracks.find(t => t.default) ?? first.tracks[0]).index;
    const trackInfo = first.tracks.find(t => t.index === track);
    if (!trackInfo) return fail('badTrack', String(track));
    const ident = first.ident;
    // 旧清单记的原片不是路径上这个文件（同路径换了片）：不许用它重建覆盖旧清单（旧片段可能是 A 唯一的原声），先重新关联。
    if (prevRow && (prevRow.media.head !== ident.head || prevRow.media.bytes !== ident.size)) return fail('swapped', 'not the original of the saved sound');

    // 可复用：旧清单的片段 + 上次失败 / 取消前已验证的片段（同 cutKey 即同一原片同一配方同一区间）。
    const reusable = new Map<string, KeepSeg>();
    for (const s of [...(prevRow?.segs ?? []), ...(prevJob?.done ?? [])]) reusable.set(s.cutKey, s);
    const keyOf = (from: number, to: number) => keepCutKey(ident.head, track, from, to);

    const prevLines = prevRow ? prevRow.lines.filter(l => !l.lost) : [];
    const plan = planKeepAudio({
      videoId, lines: parseSRT(rec.subtitleText ?? ''), marks: marks.marks, cards,
      dur: first.dur, mediaBytes: ident.size, prevLines,
      isReused: s => reusable.has(keyOf(s.from, s.to)),
    });
    // 画面（原片有真画面、设置不是只留声音时）：原声全部通过后再生成，进度和原声算在一起；可省空间把要新写的画面也算上。
    const vmode = deps.visualMake ? deps.visualMode?.() ?? 'none' : 'none';
    const vreqs = vmode !== 'none' && first.video ? visualRequests(vmode, ident.head, track, plan.segs, plan.lines) : [];
    const vFresh = visualCost(vmode, !!first.video, vreqs, visualKeys(prevRow, vreqs.length ? await deps.keptHere?.().catch(() => null) : null), ident.size, first.dur).fresh;
    const noSaving = plan.estimate.skip === 'noSaving' || (plan.estimate.saving !== null && plan.estimate.saving - vFresh <= 0);
    if (plan.estimate.skip === 'nothing' || (noSaving && !opts.force)) {
      return { status: 'skipped', reason: plan.estimate.skip === 'nothing' ? 'nothing' : 'noSaving', plan };
    }
    const planId = sha256Hex(JSON.stringify([srtHash(rec.subtitleText ?? ''), ident.head, track, plan.segs.map(s => [s.from, s.to])])).slice(0, 16);
    log({ phase: 'cutting', planId, ident, done: prevJob?.done ?? [] });
    await deps.cleanParts();

    // 切之前再探测一次：身份变了整份计划作废。
    check();
    const second = await deps.probe(rec.videoPath);
    if (!sameIdent(second.ident, ident)) return fail('ident', 'source changed since planning', { plan });

    const segs: KeepSeg[] = [];
    let reused = 0;
    const total = plan.segs.length + vreqs.length;
    // 切一段并发布。字节完全相同的段（静音、重复的片头音乐…）commit 落到同一个文件：逻辑段各自记，共用文件（§2.1）。
    const cutOne = async (src: string, from: number, to: number): Promise<KeepSeg> => {
      const c = await deps.cut(src, track, from, to, ident);
      check();
      const v = await deps.verify(c.part, to - from);
      const done = await deps.commit(c.part, v.sha256);
      return { file: done.file, sha256: v.sha256, bytes: v.bytes, from, to, cutKey: keyOf(from, to), verifiedAt: deps.now() };
    };
    opts.onProgress?.(0, total);
    for (let i = 0; i < plan.segs.length; i++) {
      check();
      const ps = plan.segs[i];
      const cutKey = keyOf(ps.from, ps.to);
      const want = ps.to - ps.from;
      const old = reusable.get(cutKey);
      let seg: KeepSeg | null = null;
      if (old) {
        try {
          const v = await deps.verify(old.file, want);
          if (v.sha256 === old.sha256) { seg = { ...old, bytes: v.bytes, verifiedAt: deps.now() }; reused++; }
        } catch { /* 文件没了或坏了：重切 */ }
      }
      if (!seg) {
        try {
          seg = await cutOne(rec.videoPath, ps.from, ps.to);
        } catch (e) {
          if (e instanceof Cancelled || signal?.aborted) throw new Cancelled();
          const err = msg(e);
          const lines = plan.lines.filter(l => l.seg === i).map(l => ({ start: l.start, text: l.text }));
          if (err.includes('keep:ident')) return fail('ident', err, { plan });
          return fail('cut', err, { plan, failures: [{ from: ps.from, to: ps.to, lines, err }] });
        }
      }
      segs.push(seg);
      log({ done: [...(job?.done ?? []).filter(s => s.cutKey !== seg!.cutKey), seg] });
      opts.onProgress?.(i + 1, total);
    }

    // 全部段通过：拼清单。对不上新字幕的旧覆盖行连同旧片段原样留下，标 lost。
    const lines: KeepLine[] = plan.lines.map(l => ({ start: l.start, end: l.end, text: l.text, file: segs[l.seg].file, seg: segs[l.seg].cutKey, roles: l.roles }));
    // 旧行带着它自己的旧逻辑段留下（旧清单的行补上 seg，之后不再按文件找）。
    const keepOld = (l: KeepLine) => {
      const ps = segOfLine(prevRow!.segs, l)!;
      const have = segs.find(s => s.cutKey === ps.cutKey); // 同一区间这次重切了：用这次的文件
      if (!have) segs.push(ps);
      lines.push({ ...l, file: (have ?? ps).file, seg: ps.cutKey, lost: true });
    };
    for (const i of plan.prevLost) keepOld(prevLines[i]);
    for (const l of prevRow?.lines.filter(x => x.lost) ?? []) keepOld(l);
    let visual: KeepVisual | undefined;
    if (vmode !== 'none' && vreqs.length) {
      const items: KeepVisualItem[] = [];
      for (let j = 0; j < vreqs.length; j++) {
        check();
        const r = vreqs[j];
        try {
          const m = await deps.visualMake!(rec.videoPath, ident, vmode, track, r.at, r.to, r.key);
          items.push({ key: r.key, at: r.at, ...(vmode === 'shot' ? {} : { to: r.to }), file: m.file, bytes: m.bytes });
        } catch (e) {
          if (e instanceof Cancelled || signal?.aborted) throw new Cancelled();
          if (msg(e).includes('keep:ident')) return fail('ident', msg(e), { plan });
          return fail('visual', msg(e), { plan });
        }
        opts.onProgress?.(plan.segs.length + j + 1, total);
      }
      visual = { mode: vmode, items };
    }
    check();
    const now = deps.now();
    const row: KeepAudioRow = {
      id: keepRowId(videoId), v: KEEP_DATA_V, videoId, srt: srtHash(rec.subtitleText ?? ''),
      media: {
        name: baseName(rec.videoPath), bytes: ident.size, mtimeMs: ident.mtimeMs, head: ident.head, dur: first.dur, track,
        codec: trackInfo.codec, ...(trackInfo.rate ? { rate: trackInfo.rate } : {}), ...(trackInfo.ch ? { ch: trackInfo.ch } : {}),
      },
      segs, lines, ...(visual ? { visual } : {}), createdAt: now, updatedAt: now,
    };
    let saved: KeepAudioRow;
    try { saved = await deps.writeKeep(row, prevRow?.updatedAt ?? null); } catch (e) { return fail('write', msg(e), { plan }); }
    log({ phase: 'built', done: [], err: undefined });
    const reqs = requestsOf(videoId, rec.videoPath, srtHash(rec.subtitleText ?? ''), marks.marks, cards);
    return { status: 'built', row: saved, plan, planId, reused, reqs };
  } catch (e) {
    if (e instanceof Cancelled || signal?.aborted) {
      if (job) safeLog({ phase: 'failed', err: 'cancelled' });
      return { status: 'cancelled' };
    }
    return fail('cut', msg(e));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
