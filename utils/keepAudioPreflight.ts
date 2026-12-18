// 释放原片前的预检（docs/keep-audio.md §6，纯逻辑，test-keep-audio-release.mjs 守着）：单集与批量共用。
// 输入是 keepAudioPreflightRun.ts 读来的一切（记录、别的记录、标记、卡片、清单、任务日志、探测、文件位置、证据表、忙碌状态），
// 输出阻塞原因、所有权（App 管理 / 外部文件）、展示数字、引用指纹与覆盖需求指纹（令牌绑定它们，确认时变了就作废）。读失败一律算阻塞。
// 多音轨：调用方可指定音轨（单集对话框里用户选的），不指定用默认轨；选中的音轨进计划、覆盖需求指纹与授权。
import { parseSRT } from './srtParser';
import { sha256Hex, srtHash } from './syncClock';
import { planKeepAudio, type KeepNeedCheck, type KeepPlan } from './keepAudioPlan';
import { keepCutKey } from './keepAudioBuild';
import { needKeyOf } from './keepAudioCover';
import type { KeepLoad } from './keepAudioStore';
import type { KeepJob } from './keepAudioJobs';
import { sameIdent, type KeepAudioTrack, type KeepIdent, type KeepProbe, type KeepWhere, type KeepWhereAll } from './keepAudioTypes';
import type { MadeEntry } from './keepAudioMade';
import type { WatchMark } from './watchMarksPure';
import type { ReviewCard } from './reviewSchedule';
import { visualCost, visualKeys, visualRequests, type KeepVisualMode } from './keepVisual';

/** 可用空间至少要比新增片段多这么多（字节）。 */
export const SPACE_MARGIN = 64 * 1024 * 1024;

export type BlockCode =
  | 'nothing' | 'noSaving' | 'importing' | 'missing' | 'noSource' | 'subsBad' | 'needCheck' | 'shared' | 'space'
  | 'inUse' | 'restore' | 'sync' | 'keepUnknown' | 'marksUnknown' | 'jobsUnknown' | 'probe' | 'swapped';
/** 只是「这集不用做」：批量里算跳过，不算失败。 */
export const SKIP_CODES: readonly BlockCode[] = ['nothing', 'noSaving'];

export interface Blocker { code: BlockCode; detail?: string }
export type Owner = { kind: 'app'; by: MadeEntry['by'] } | { kind: 'external'; why: 'noEvidence' | 'changed' | 'unreadable' | 'outside' | 'symlink' | 'notFile' | 'hardlink' | 'shared' };

export interface PreflightRecord { id: string; displayName: string; videoFileName: string; videoPath?: string; subtitleText: string; importJob?: unknown }
export interface PreflightOther { id: string; displayName: string; paths: string[] } // 另一条记录用到的文件：videoPath + 导入中的 source / converted

export interface PreflightIn {
  rec: PreflightRecord;
  others: PreflightOther[];
  marks: { status: string; marks: WatchMark[] };
  cards: ReviewCard[];
  keep: KeepLoad;
  jobs: { ok: true; job?: KeepJob } | { ok: false; err: string };
  probe: KeepProbe | { error: string } | null;  // null = 没探测（没有路径）
  where: KeepWhereAll | null;                     // items 顺序 = [这集的路径, ...others 的 paths 依次摊平]；null = 读不出
  made: MadeEntry | null;
  restorePending: boolean;
  syncing: boolean;
  uploading: boolean;                             // 这集原片正发给手机（同步整集音频）
  track?: number;                                 // 用户选的音轨（0:a:N）；不给 = 默认轨（没标默认的取第一条）
  visual?: KeepVisualMode;                        // 设置「保留画面」档位（§4.1）；不给 = 只留声音
  keptHere?: ReadonlyMap<string, number> | null;  // kept-audio/ 里此刻的文件名 → 大小（判断哪些画面已在本机）；null = 读不出
}

export interface KeepPreflight {
  videoId: string;
  title: string;
  name: string;
  path: string | null;
  bytes: number | null;
  ident: KeepIdent | null;
  status: 'ready' | 'blocked' | 'skip' | 'done';
  blockers: Blocker[];
  owner: Owner;
  plan: KeepPlan | null;
  marks: number;        // 有效标记条数
  extraCards: number;   // 不在标记句上的卡
  covered: number;      // 覆盖句数（含前后句、卡片句）
  newBytes: number;     // 预计新增片段体积（已有已验证段不计）
  saving: number | null;
  reusedSegs: number;
  needCheck: KeepNeedCheck[];
  lostCards: { start: number; end: number; text: string }[]; // 移走原片后会没有原声的卡：覆盖不到、也没自带片段（不阻止，但要用户看过名单确认）
  shared: { id: string; title: string }[];
  keptLines: number;    // 已有清单里可试听的覆盖行
  refsKey: string;      // 引用指纹：令牌绑定它
  tracks: KeepAudioTrack[]; // 原片的全部音轨（> 1 条时单集对话框给选择 + 试听）
  track: number | null;     // 这次计划用的音轨
  needKey: string | null;   // 覆盖需求指纹（utils/keepAudioCover.ts）：没有计划 = null
  visualMode: KeepVisualMode; // 这次会留的画面（原片没有真画面 = none）
  visualBytes: number;        // 画面预计体积（已计入空间核对）
}

const errOf = (p: PreflightIn['probe']): string | null => (p && 'error' in p ? p.error : null);

const clock = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  const p2 = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}` : `${Math.floor(s / 60)}:${p2(s % 60)}`;
};
/** 需核实的标记逐条「原时间 「原文」」：单集预检与批量结果共用，用户照着去看剧里删掉或重新标。 */
export const needCheckLines = (pf: Pick<KeepPreflight, 'needCheck'>): string[] => pf.needCheck.map(c => `${clock(c.start)} 「${c.text}」`);
/** 会没有原声的卡逐张「原时间 「卡片文字」」：单集预检与批量结果共用。 */
export const lostCardLines = (pf: Pick<KeepPreflight, 'lostCards'>): string[] => pf.lostCards.map(c => `${clock(c.start)} 「${c.text}」`);

function sharedWith(me: KeepWhere | undefined, path: string, others: PreflightOther[], items: KeepWhere[]): { id: string; title: string }[] {
  const out: { id: string; title: string }[] = [];
  let k = 1;
  for (const o of others) {
    let hit = false;
    for (const p of o.paths) {
      const w = items[k++];
      if (p === path) hit = true;
      else if (me?.canon && w?.canon && w.canon === me.canon) hit = true;
      else if (me?.dev && me.ino && w?.dev === me.dev && w?.ino === me.ino) hit = true;
    }
    if (hit) out.push({ id: o.id, title: o.displayName });
  }
  return out;
}

/**
 * 所有权要正面证据：证据表里有这条路径且带导入时的文件身份 + 在自有目录 + 普通文件 + 非链接 + 硬链接数 1 +
 * 此刻的规范路径与身份（大小 / mtime / dev / ino / 首尾哈希）都和导入时一样 + 没人共用。
 */
export function ownerOf(made: MadeEntry | null, me: KeepWhere | undefined, probe: KeepProbe | null, shared: number): Owner {
  if (!made || !made.ident) return { kind: 'external', why: 'noEvidence' }; // 老证据没有身份：不算数
  if (!me || !me.canon) return { kind: 'external', why: 'unreadable' };
  if (!me.inOwn) return { kind: 'external', why: 'outside' };
  if (me.isSymlink || probe?.isSymlink) return { kind: 'external', why: 'symlink' };
  if (!me.isFile || (probe && !probe.isFile)) return { kind: 'external', why: 'notFile' };
  if (me.nlink !== 1 || (probe && probe.nlink !== null && probe.nlink !== 1)) return { kind: 'external', why: 'hardlink' };
  if (!probe) return { kind: 'external', why: 'unreadable' };
  if (made.ident.canon !== me.canon || !sameIdent(made.ident, probe.ident)) return { kind: 'external', why: 'changed' };
  if (shared > 0) return { kind: 'external', why: 'shared' };
  return { kind: 'app', by: made.by };
}

/** 引用指纹：标记（含句尾）、这集卡片（含句尾与听辨选区）、清单版本、记录路径与字幕、共享名单。任一变了 = 旧计划作废。 */
export function refsKeyOf(i: Pick<PreflightIn, 'rec' | 'marks' | 'cards' | 'keep'>, shared: string[]): string {
  const marks = i.marks.marks.map(m => [m.id, m.start, m.end, m.text, !!m.lost]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const focus = (c: ReviewCard) => (c.focus ?? []).map(f => [f.from, f.to, !!f.lost]);
  const cards = i.cards.filter(c => c.videoId === i.rec.id).map(c => [c.id, c.start, c.end, c.text, focus(c)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const keep = i.keep.status === 'ok' ? i.keep.row.updatedAt : i.keep.status;
  return sha256Hex(JSON.stringify([i.rec.videoPath ?? null, srtHash(i.rec.subtitleText ?? ''), i.marks.status, marks, cards, keep, [...shared].sort()]));
}

export function preflightOf(i: PreflightIn): KeepPreflight {
  const blockers: Blocker[] = [];
  const add = (code: BlockCode, detail?: string) => { if (!blockers.some(b => b.code === code)) blockers.push(detail ? { code, detail } : { code }); };
  const { rec } = i;
  const path = rec.videoPath || null;
  const probe = i.probe && !('error' in i.probe) ? i.probe : null;
  const pErr = errOf(i.probe);
  const items = i.where?.items ?? [];
  const me = items[0];
  const shared = path ? sharedWith(me, path, i.others, items) : [];
  const keepRow = i.keep.status === 'ok' ? i.keep.row : null;
  const keptLines = keepRow ? keepRow.lines.filter(l => !l.lost).length : 0;

  if (rec.importJob) add('importing');
  if (i.restorePending) add('restore');
  if (i.syncing) add('sync');
  if (i.uploading) add('inUse');
  if (i.marks.status !== 'ok') add('marksUnknown', i.marks.status);
  if (i.keep.status === 'unknown') add('keepUnknown', i.keep.why);
  if ('err' in i.jobs) add('jobsUnknown', i.jobs.err);
  if (!path) add('noSource');
  const gone = !!pErr && pErr.startsWith('missing:video');
  if (gone) add('missing');
  else if (pErr) add('probe', pErr);
  if (probe && (!probe.isFile || !probe.tracks.length || !(probe.dur && probe.dur > 0))) add('noSource', !probe.isFile ? 'notFile' : !probe.tracks.length ? 'noAudio' : 'noDuration');
  if (shared.length) add('shared', shared.map(s => s.title).join(' · '));
  // 这集已有原声清单，但路径上的文件和清单记的原片不是同一个（大小 / 首尾哈希不符）：先重新关联，绝不拿它重建、覆盖旧清单。
  if (keepRow && probe && (keepRow.media.head !== probe.ident.head || keepRow.media.bytes !== probe.ident.size)) add('swapped');

  const lines = parseSRT(rec.subtitleText ?? '');
  if (!lines.length && !rec.importJob) add('subsBad');

  // 音轨：指定的必须存在（否则 noSource/badTrack），不指定用默认轨。
  const track = !probe || !probe.tracks.length ? null : i.track ?? (probe.tracks.find(t => t.default) ?? probe.tracks[0]).index;
  if (probe && probe.tracks.length && i.track !== undefined && !probe.tracks.some(t => t.index === i.track)) add('noSource', 'badTrack');

  const vMode: KeepVisualMode = probe && probe.video ? i.visual ?? 'none' : 'none';
  // 画面：总量（显示）与要新写的量（已在旧清单里的直接复用；空间核对、可省空间用它）。
  const visualOfPlan = (p: KeepPlan, tr: number) => vMode === 'none' || !probe ? { total: 0, fresh: 0 }
    : visualCost(vMode, true, visualRequests(vMode, probe.ident.head, tr, p.segs, p.lines), visualKeys(keepRow, i.keptHere), probe.ident.size, probe.dur ?? 0);
  let vCost = { total: 0, fresh: 0 };
  let plan: KeepPlan | null = null;
  if (probe && track !== null && probe.dur && probe.dur > 0 && lines.length && i.marks.status === 'ok' && i.keep.status !== 'unknown' && i.jobs.ok) {
    const reusable = new Set([...(keepRow?.segs ?? []), ...(i.jobs.job?.done ?? [])].map(s => s.cutKey));
    plan = planKeepAudio({
      videoId: rec.id, lines, marks: i.marks.marks, cards: i.cards, dur: probe.dur, mediaBytes: probe.ident.size,
      prevLines: keepRow ? keepRow.lines.filter(l => !l.lost) : [],
      isReused: s => reusable.has(keepCutKey(probe.ident.head, track, s.from, s.to)),
    });
    vCost = visualOfPlan(plan, track);
    if (plan.blocked) add('needCheck', String(plan.needCheck.length));
    const skip = plan.estimate.skip ?? (plan.estimate.saving !== null && plan.estimate.saving - vCost.fresh <= 0 ? 'noSaving' : null);
    if (skip) add(skip);
    if (i.where === null || i.where.free === null) add('space', 'unknown');
    else if (i.where.free < plan.estimate.newBytes + vCost.fresh + SPACE_MARGIN) add('space', String(i.where.free));
  }

  const markRows = new Set(plan?.lines.filter(l => l.roles.includes('mark')).map(l => l.row) ?? []);
  const extraCards = plan ? plan.lines.filter(l => !markRows.has(l.row) && (l.roles.includes('card') || l.roles.includes('word'))).length : 0;
  const done = gone && !!keepRow?.released;
  const onlySkip = blockers.length > 0 && blockers.every(b => SKIP_CODES.includes(b.code));
  return {
    videoId: rec.id,
    title: rec.displayName,
    name: rec.videoFileName,
    path,
    bytes: probe?.ident.size ?? null,
    ident: probe?.ident ?? null,
    status: done ? 'done' : blockers.length === 0 ? 'ready' : onlySkip ? 'skip' : 'blocked',
    blockers: done ? [] : blockers,
    owner: ownerOf(i.made, me, probe, shared.length),
    plan,
    marks: plan ? plan.stats.marks - plan.needCheck.length : i.marks.marks.length,
    extraCards,
    covered: plan?.lines.length ?? 0,
    newBytes: plan?.estimate.newBytes ?? 0,
    saving: plan && plan.estimate.saving !== null ? plan.estimate.saving - vCost.fresh : null,
    reusedSegs: plan?.segs.filter(s => s.reused).length ?? 0,
    needCheck: plan?.needCheck ?? [],
    lostCards: (plan?.unmatched ?? []).filter(u => !i.cards[u.idx]?.clip).map(u => ({ start: u.start, end: u.end, text: u.text })),
    shared,
    keptLines,
    refsKey: refsKeyOf(i, shared.map(s => s.id)),
    tracks: probe?.tracks ?? [],
    track,
    visualMode: vMode,
    visualBytes: vCost.total,
    needKey: plan && probe && track !== null ? needKeyOf(plan.lines, srtHash(rec.subtitleText ?? ''), probe.ident.head, track) : null,
  };
}
