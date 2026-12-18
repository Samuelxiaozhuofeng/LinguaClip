// 保留原声端到端测试共用的「真世界」（docs/keep-audio.md §10）：真文件系统 + 真 ffmpeg 实现的 utils/desktop 替身——keep_audio_*、
// 备份打包 / 解包 / 核对、卡片片段清扫按 src-tauri/src 的约定照做（白名单名字、身份复核、只动 kept-audio/ 或 clips/），
// 系统废纸篓是可注入的替身（默认把文件挪进隔离的 trash 目录并计数）；另有样片生成、片段解码与 Goertzel 频率判断、文件指纹。
// 只给 test-keep-audio-e2e.mjs / test-keep-audio-faults.mjs 用；一切都在调用方给的临时目录里。
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, statfsSync,
  unlinkSync, writeFileSync, openSync, readSync, closeSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

export const hasFfmpeg = () => {
  const a = spawnSync('ffmpeg', ['-hide_banner', '-version'], { encoding: 'utf8' });
  const b = spawnSync('ffprobe', ['-hide_banner', '-version'], { encoding: 'utf8' });
  return !a.error && a.status === 0 && !b.error && b.status === 0;
};
export const ff = args => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-y', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  return { ok: r.status === 0, err: (r.stderr || '').trim() };
};
export const must = args => { const r = ff(args); if (!r.ok) throw new Error(r.err); };
export const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

/** 一组文件此刻的 sha256 + mtime + 大小（不在 = null）：「未获授权的文件零变化」就比它。 */
export const fingerprint = paths => Object.fromEntries(paths.map(p => {
  if (!existsSync(p)) return [p, null];
  const st = statSync(p);
  return [p, { sha: sha256File(p), mtimeMs: st.mtimeMs, size: st.size }];
}));

const HEAD = 4 * 1024 * 1024;
function headHash(p, size) {
  const h = createHash('sha256');
  const fd = openSync(p, 'r');
  try {
    const take = (pos, len) => { const b = Buffer.alloc(len); const n = readSync(fd, b, 0, len, pos); h.update(b.subarray(0, n)); };
    if (size <= 2 * HEAD) take(0, size);
    else { take(0, HEAD); take(size - HEAD, HEAD); }
  } finally { closeSync(fd); }
  h.update(String(size));
  return h.digest('hex');
}
const identOf = p => {
  const st = statSync(p);
  return { size: st.size, mtimeMs: Math.floor(st.mtimeMs), dev: String(st.dev), ino: String(st.ino), head: headHash(p, st.size) };
};
const sameIdent = (a, b) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.dev === b.dev && a.ino === b.ino && a.head === b.head;

function ffprobe(p) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', p], { encoding: 'utf8', maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new Error(`probe: ${(r.stderr || '').trim()}`);
  return JSON.parse(r.stdout);
}

const KEPT_NAME = /^[0-9a-f]{32}\.(part|m4a)$/;

/**
 * 真世界。root 下：own/（自有目录，含 kept-audio/、clips/、backups/）、trash/（系统废纸篓替身）。
 * faults（可随时改）：free（可用空间字节，null = 读不出）、noFfmpeg、cutErr(i) → 这一刀失败的错误文字（会留下半截 .part）、
 * hangCut(i) → 这一刀写一半后永远不返回（模拟被杀）、trashErr → 系统废纸篓拒绝的错误文字、beforeTrash(path)、dieAfterTrash（移走后不回报就死）、
 * free 可以是 (第一条路径) => 字节、dead（之后一切原生调用都挂住）、grantTtl（原生授权有效期 ms）、presence(path) → 注入 'unknown'。
 */
export function createWorld(root, { keepCutArgs }) {
  const own = join(root, 'own');
  const kept = join(own, 'kept-audio');
  const clips = join(own, 'clips');
  const backups = join(own, 'backups');
  const trash = join(root, 'trash');
  for (const d of [kept, clips, backups, trash]) mkdirSync(d, { recursive: true });
  const ownReal = realpathSync(own);
  const faults = { free: undefined, noFfmpeg: false, cutErr: null, hangCut: null, trashErr: null, beforeTrash: null, dieAfterTrash: false, dead: false, grantTtl: undefined, presence: null };
  const calls = { cut: 0, trash: [], remove: [], sweep: [], cancel: 0, verify: 0 };
  let running = null; // 正在跑的 ffmpeg 子进程
  const hang = () => new Promise(() => {});
  const keptFile = name => {
    if (!KEPT_NAME.test(name)) throw new Error(`keep:name ${name}`);
    return join(kept, name);
  };

  const probeIdent = async path => {
    let st;
    try { st = lstatSync(path); } catch { throw new Error(`missing:video ${path}`); }
    const real = statSync(path);
    return { isFile: real.isFile(), isSymlink: st.isSymbolicLink(), nlink: real.nlink, ident: identOf(path) };
  };
  const probe = async path => {
    let st;
    try { st = lstatSync(path); } catch { throw new Error(`missing:video ${path}`); }
    const isSymlink = st.isSymbolicLink();
    const real = statSync(path);
    const info = ffprobe(path);
    const audio = info.streams.filter(s => s.codec_type === 'audio');
    return {
      isFile: real.isFile(), isSymlink, nlink: real.nlink, exact: true, ident: identOf(path),
      dur: Number(info.format?.duration) || null, start: Number(info.format?.start_time) || 0,
      tracks: audio.map((s, i) => ({ index: i, codec: s.codec_name, rate: Number(s.sample_rate) || null, ch: s.channels ?? null, lang: s.tags?.language ?? null, default: !!s.disposition?.default })),
    };
  };

  const cut = async (src, track, from, to, ident) => {
    if (faults.noFfmpeg) throw new Error('missing:ffmpeg');
    if (!sameIdent(identOf(src), ident)) throw new Error('keep:ident source changed');
    const i = calls.cut++;
    const name = `${randomBytes(16).toString('hex')}.part`;
    const out = join(kept, name);
    if (faults.hangCut?.(i)) { writeFileSync(out, randomBytes(2048)); faults.dead = true; return hang(); } // 写了一半就被杀
    const err = faults.cutErr?.(i);
    if (err) { writeFileSync(out, randomBytes(1024)); throw new Error(`ffmpeg: ${err}`); }
    const code = await new Promise(res => {
      running = spawn('ffmpeg', keepCutArgs(src, track, from, to, out), { stdio: ['ignore', 'ignore', 'pipe'] });
      let e = '';
      running.stderr.on('data', d => { e += d; });
      running.on('close', c => { running = null; res(c === 0 ? null : e.trim() || `exit ${c}`); });
    });
    if (code) { rmSync(out, { force: true }); throw new Error(`ffmpeg: ${code}`); }
    return { part: name, bytes: statSync(out).size };
  };

  // 照 keep_audio.rs verify_in：要有音轨、-xerror 解码无错、解码实际产出的时长（-progress）≥ 请求 − 0.05 s。
  const verifyIn = async (dir, name, expectDur) => {
    calls.verify++;
    if (!KEPT_NAME.test(name)) throw new Error(`keep:name ${name}`);
    const p = join(dir, name);
    if (!existsSync(p) || lstatSync(p).isSymbolicLink()) throw new Error('keep:missing');
    if (faults.noFfmpeg) throw new Error('missing:ffmpeg');
    let info;
    try { info = ffprobe(p); } catch (e) { throw new Error(`keep:verify ${e.message}`); }
    const a = info.streams.find(s => s.codec_type === 'audio');
    if (!a) throw new Error('keep:verify no audio');
    const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-xerror', '-i', p, '-map', '0:a:0', '-f', 'null', '-progress', 'pipe:1', '-nostats', '-'], { encoding: 'utf8', maxBuffer: 1 << 24 });
    if (r.status !== 0 || (r.stderr || '').trim()) throw new Error(`keep:verify decode ${(r.stderr || '').trim()}`);
    const us = [...r.stdout.matchAll(/^out_time_us=(\d+)$/gm)].pop()?.[1];
    if (us === undefined) throw new Error('keep:verify no_duration');
    const dur = Number(us) / 1e6;
    if (dur + 0.05 < expectDur) throw new Error(`keep:verify short ${dur} < ${expectDur}`);
    return { sha256: sha256File(p), bytes: statSync(p).size, dur };
  };
  const verify = (name, expectDur) => verifyIn(kept, name, expectDur);
  const stage = join(own, 'kept-restore');

  const commit = async (part, sha) => {
    const p = keptFile(part);
    if (sha256File(p) !== sha) throw new Error('keep:sha');
    const file = `${sha.slice(0, 32)}.m4a`;
    const dst = join(kept, file);
    if (existsSync(dst) && sha256File(dst) === sha) { unlinkSync(p); return { file, bytes: statSync(dst).size, reused: true }; }
    renameSync(p, dst);
    return { file, bytes: statSync(dst).size, reused: false };
  };

  const cleanParts = async olderMs => {
    let n = 0;
    for (const f of readdirSync(kept)) {
      if (!/^[0-9a-f]{32}\.part$/.test(f)) continue;
      if (olderMs != null && Date.now() - statSync(join(kept, f)).mtimeMs < olderMs) continue;
      unlinkSync(join(kept, f)); n++;
    }
    return n;
  };

  const whereOne = path => {
    try {
      const l = lstatSync(path);
      const canon = realpathSync(path);
      const st = statSync(path);
      return { path, canon, dev: String(st.dev), ino: String(st.ino), nlink: st.nlink, isFile: st.isFile(), isSymlink: l.isSymbolicLink(), inOwn: canon.startsWith(ownReal + sep), size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
    } catch { return { path, canon: null, dev: null, ino: null, nlink: null, isFile: false, isSymlink: false, inOwn: false, size: null, mtimeMs: null }; }
  };
  const where = async paths => {
    const items = paths.map(whereOne);
    let free = typeof faults.free === 'function' ? faults.free(paths[0]) : faults.free;
    if (free === undefined) { const s = statfsSync(own); free = s.bavail * s.bsize; }
    return { items, free };
  };

  // 系统废纸篓替身：把文件原样挪进 trash/（内容与 mtime 不变）；faults.trashErr = 拒绝。
  const systemTrash = path => {
    if (faults.trashErr) throw new Error(faults.trashErr);
    const dst = join(trash, `${calls.trash.length}-${basename(path)}`);
    renameSync(path, dst);
    return dst;
  };
  // 原生一次性授权（照 keep_audio_grant.rs）：authorize 记下路径 / 身份 / 计划摘要、有效期；trash 取出即删（只能用一次）、
  // 过期 / 摘要不符拒绝，再逐项复核（不是目录、不是链接、单链接、在自有目录、身份没变），移走后确认原路径已不在。faults.grantTtl 改有效期。
  const grants = new Map();
  const checkPath = (path, ident) => {
    let l;
    try { l = lstatSync(path); } catch { throw new Error(`missing:video ${path}`); }
    if (l.isDirectory()) throw new Error('keep:not_file');
    if (l.isSymbolicLink()) throw new Error('keep:symlink');
    if (l.nlink !== 1) throw new Error('keep:hardlink');
    if (!realpathSync(path).startsWith(ownReal + sep)) throw new Error('keep:outside');
    if (!sameIdent(identOf(path), ident)) throw new Error('keep:ident changed');
  };
  const authorizeCmd = async (path, ident, digest) => {
    checkPath(path, ident);
    const id = `g${grants.size + 1}-${Date.now()}`;
    grants.set(id, { path, ident, digest, until: Date.now() + (faults.grantTtl ?? 30 * 60_000) });
    return id;
  };
  const trashCmd = async (grant, digest) => {
    const g = grants.get(grant);
    grants.delete(grant);
    if (!g) throw new Error('keep:grant none');
    if (Date.now() > g.until) throw new Error('keep:grant expired');
    if (g.digest !== digest) throw new Error('keep:grant digest');
    await faults.beforeTrash?.(g.path); // 例如：App 复核之后、原生调用之前原片被换掉
    checkPath(g.path, g.ident);
    calls.trash.push(g.path);
    systemTrash(g.path);
    if (faults.dieAfterTrash) { faults.dead = true; return hang(); } // 已进废纸篓、还没回报就被杀
    if (existsSync(g.path)) throw new Error('keep:still_there');
  };
  // 三态在不在（照 keep_audio_presence）：父目录在、文件不在才是 absent；faults.presence(path) 可注入 'unknown'。
  const presenceCmd = async path => {
    const inj = faults.presence?.(path);
    if (inj) return inj;
    try { lstatSync(path); return 'present'; } catch {
      try { return lstatSync(dirname(path)).isDirectory() ? 'absent' : 'unknown'; } catch { return 'unknown'; }
    }
  };

  // --- 备份：一份「zip」= backups/ 下一个目录（manifest.json、data.json、files/kept-audio/*），语义照 backup.rs ---
  const bdir = p => p;
  const readManifest = p => readFileSync(join(bdir(p), 'manifest.json'), 'utf8');
  const listZips = () => readdirSync(backups).filter(n => n.endsWith('.zip')).map(n => join(backups, n));
  const zipKept = (p, name) => join(bdir(p), 'files', 'kept-audio', name);
  const localState = e => {
    const p = join(kept, e.name);
    if (!existsSync(p)) return null;
    return statSync(p).size === e.bytes && sha256File(p) === e.sha256 ? 'local' : 'bad';
  };
  let autoSeq = 0;

  const bridge = {
    appVersion: async () => '1.0.0',
    ownDir: async () => own,
    pathExists: async p => existsSync(p),
    keptAudioPath: async f => join(kept, f),
    videoSrcFromPath: p => p,
    revealInFolder: async () => {},
    keepAudioProbe: probe,
    keepAudioIdent: async path => { const { isFile, isSymlink, nlink, ident } = await probeIdent(path); return { isFile, isSymlink, nlink, ident }; },
    keepAudioCut: cut,
    keepAudioCancel: async () => { calls.cancel++; running?.kill('SIGKILL'); },
    keepAudioVerify: verify,
    keepAudioCommit: commit,
    keepAudioCleanParts: cleanParts,
    keepAudioWhere: where,
    keepAudioAuthorize: authorizeCmd,
    keepAudioTrash: trashCmd,
    keepAudioPresence: presenceCmd,
    keepAudioList: async () => readdirSync(kept).filter(n => KEPT_NAME.test(n)).map(name => { const st = statSync(join(kept, name)); return { name, bytes: st.size, mtimeMs: st.mtimeMs }; }),
    keepAudioRemove: async names => {
      let n = 0;
      for (const x of names) { if (!/^[0-9a-f]{32}\.m4a$/.test(x)) throw new Error('keep:name'); calls.remove.push(x); if (existsSync(join(kept, x))) { unlinkSync(join(kept, x)); n++; } }
      return n;
    },
    clipPath: async f => join(clips, f),
    cutClip: async () => { throw new Error('clip: not in this test'); },
    backupKeptClips: async () => [],
    // 卡片片段清扫：只扫 clips/（与 clips.rs 一致），名单外的删掉。
    sweepClips: async keep => {
      const want = new Set(keep);
      let n = 0;
      for (const f of readdirSync(clips)) if (!want.has(f)) { unlinkSync(join(clips, f)); n++; }
      calls.sweep.push(n);
      return n;
    },
    backupWrite: async (dest, kind, manifest, data, files, _images, keptNames) => {
      const path = dest ?? join(backups, kind === 'pre' ? `LinguaClip-pre-${Date.now()}${++autoSeq}.zip` : `LinguaClip-auto-2026-12-${String(++autoSeq).padStart(2, '0')}.zip`);
      rmSync(path, { recursive: true, force: true });
      mkdirSync(join(path, 'files', 'kept-audio'), { recursive: true });
      writeFileSync(join(path, 'manifest.json'), manifest);
      writeFileSync(join(path, 'data.json'), data);
      if (files) for (const n of keptNames ?? []) if (existsSync(join(kept, n))) copyFileSync(join(kept, n), zipKept(path, n));
      return path;
    },
    backupList: async () => listZips().filter(p => !p.endsWith('restore-staged.zip')).map(path => ({ path, manifest: readManifest(path) })),
    backupRead: async path => ({ manifest: readManifest(path), data: readFileSync(join(path, 'data.json'), 'utf8') }),
    backupStage: async path => {
      const st = join(backups, 'restore-staged.zip');
      rmSync(st, { recursive: true, force: true });
      spawnSync('cp', ['-a', path, st]);
      return st;
    },
    // 手动备份带原声（backup_kept.rs backup_write_kept）：现算哈希，只装对的，逐条报实际结果。
    backupWriteKept: async (dest, kind, manifest, data, _images, entries) => {
      const ok = [];
      const states = entries.map(e => {
        const st = localState(e);
        if (st === 'local') { ok.push(e.name); return { name: e.name, state: 'zip' }; }
        return { name: e.name, state: st === 'bad' ? 'bad' : 'missing' };
      });
      const path = await bridge.backupWrite(dest, kind, manifest, data, true, _images, ok);
      return { path, kept: states };
    },
    // 恢复暂存（backup_kept_stage / _promote）：先解到 own/kept-restore/，校验通过才发布进 kept-audio/。
    backupKeptStage: async (path, entries) => {
      rmSync(stage, { recursive: true, force: true });
      mkdirSync(stage, { recursive: true });
      return entries.map(e => {
        let zipBad = false;
        const z = zipKept(path, e.name);
        if (existsSync(z)) {
          if (statSync(z).size === e.bytes && sha256File(z) === e.sha256) { copyFileSync(z, join(stage, e.name)); return { name: e.name, state: 'zip' }; }
          zipBad = true;
        }
        return { name: e.name, state: localState(e) ?? (zipBad ? 'bad' : 'missing') };
      });
    },
    keepAudioVerifyStaged: (name, expectDur) => verifyIn(stage, name, expectDur),
    backupKeptPromote: async names => {
      let n = 0;
      for (const name of names) {
        const here = join(kept, name);
        if (existsSync(here) && sha256File(here).startsWith(name.slice(0, 32))) continue;
        copyFileSync(join(stage, name), here); n++;
      }
      rmSync(stage, { recursive: true, force: true });
      return n;
    },
    backupUnpack: async (path, skipKept) => {
      if (skipKept) return 0;
      let n = 0;
      const d = join(path, 'files', 'kept-audio');
      for (const name of existsSync(d) ? readdirSync(d) : []) {
        if (!/^[0-9a-f]{32}\.m4a$/.test(name)) continue;
        const here = join(kept, name);
        if (existsSync(here) && sha256File(here).startsWith(name.slice(0, 32))) continue;
        if (!sha256File(join(d, name)).startsWith(name.slice(0, 32))) continue;
        copyFileSync(join(d, name), here); n++;
      }
      return n;
    },
    backupRemove: async names => { for (const n of names) rmSync(join(backups, n), { recursive: true, force: true }); },
    backupKeptAudio: async () => {
      const out = new Set();
      for (const p of listZips()) {
        if (!/\/(LinguaClip-(auto|pre)-[^/]*\.zip|restore-staged\.zip)$/.test(p)) continue;
        let m; try { m = JSON.parse(readManifest(p)); } catch { return null; }
        for (const e of m.keptAudio ?? []) out.add(e.name);
      }
      return [...out].sort();
    },
    backupKeptCheck: async (path, entries) => entries.map(e => {
      let zipBad = false;
      if (path) {
        const z = zipKept(path, e.name);
        if (existsSync(z)) { if (statSync(z).size === e.bytes && sha256File(z) === e.sha256) return { name: e.name, state: 'zip' }; zipBad = true; }
      }
      return { name: e.name, state: localState(e) ?? (zipBad ? 'bad' : 'missing') };
    }),
    trashFile: async () => { throw new Error('trashFile must not be used'); },
    syncWebdavSupported: () => false,
  };
  // 每个 App 实例（模块实例）拿自己的一代桥：retire() 之后旧实例的原生调用永远挂住（死进程不会复活），新实例拿新的一代。
  // 每次调用都查 world.bridge 上的现值，测试可以临时替换某个命令。
  let gen = null;
  const nextGen = () => {
    if (gen) gen.dead = true;
    const me = { dead: false };
    gen = me;
    const out = {};
    for (const k of Object.keys(bridge)) {
      out[k] = k === 'videoSrcFromPath' || k === 'syncWebdavSupported' ? (...a) => bridge[k](...a)
        : (...a) => { if (faults.dead) me.dead = true; return me.dead ? hang() : bridge[k](...a); };
    }
    return out;
  };
  return { own, kept, clips, backups, trash, faults, calls, bridge, nextGen, ident: identOf };
}

/** esbuild 插件：把 './desktop' 换成转发到 globalThis.__BRIDGE__（模块加载那一刻的那一代）的模块（名字取自真 utils/desktop.ts + desktopKeep.ts，没实现的调用就报错）。 */
export const desktopBridgePlugin = {
  name: 'desktop-bridge',
  setup(b) {
    b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'virtual-desktop', namespace: 'mock' }));
    b.onResolve({ filter: /^\.\.\/components\/Dialog$/ }, () => ({ path: 'virtual-dialog', namespace: 'mock' }));
    b.onLoad({ filter: /^virtual-dialog$/, namespace: 'mock' }, () => ({ contents: 'export const dialog = { alert: async () => {}, confirm: async () => true };', loader: 'js' }));
    b.onLoad({ filter: /^virtual-desktop$/, namespace: 'mock' }, () => {
      const src = ['utils/desktop.ts', 'utils/desktopKeep.ts'].map(f => readFileSync(f, 'utf8')).join('\n');
      const names = new Set([...src.matchAll(/^export (?:const|async function|function|let) (\w+)/gm)].map(m => m[1]));
      for (const m of src.matchAll(/^export \{([^}]*)\}/gm)) {
        for (const part of m[1].split(',')) { const w = part.trim().split(/\s+as\s+/).pop(); if (/^\w+$/.test(w ?? '') && w !== 'type') names.add(w); }
      }
      return {
        contents: ['const BR = globalThis.__BRIDGE__; const B = () => BR; // 本实例的那一代桥', ...[...names].map(k => `export const ${k} = (...a) => { const f = B().${k}; if (!f) throw new Error('unused desktop call: ${k}'); return f(...a); };`)].join('\n'),
        loader: 'js',
      };
    });
  },
};

// --- 声音：解码成 16 kHz 单声道，Goertzel 判断每个时刻的频率 ---
export const SR = 16000;
export function decodeS16(file, { from = 0, dur } = {}) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', ...(from ? ['-ss', from.toFixed(3)] : []), '-i', file, ...(dur ? ['-t', dur.toFixed(3)] : []), '-ac', '1', '-ar', String(SR), '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`decode ${file}: ${r.stderr}`);
  return r.stdout;
}
/** 浏览器 decodeUrl 的 node 版（给 playCheckRow 用）：真解码出 Float32 样本。 */
export function decodeF32(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-i', file, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`decode: ${String(r.stderr).trim()}`);
  const data = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
  return { duration: data.length / SR, sampleRate: SR, length: data.length, data };
}
const W = 400; // 25 ms
const goertzel = (buf, at, f) => {
  const k = 2 * Math.cos((2 * Math.PI * f) / SR);
  let a = 0, b = 0;
  for (let i = 0; i < W; i++) { const x = buf.readInt16LE((at + i) * 2) / 32768 + k * a - b; b = a; a = x; }
  return Math.sqrt(Math.max(0, a * a + b * b - k * a * b)) / W;
};
/** [t0, t1]（秒，相对 buf 开头）里占多数的频率（候选之外 / 太弱 = 0），两头各让开 40 ms。 */
export function dominant(buf, t0, t1, cands) {
  const votes = new Map();
  const nS = buf.length / 2;
  for (let at = Math.floor((t0 + 0.04) * SR); at + W <= Math.min(nS, Math.floor((t1 - 0.04) * SR)); at += 160) {
    let best = 0, bestE = 0.02;
    for (const f of cands) { const e = goertzel(buf, at, f); if (e > bestE) { bestE = e; best = f; } }
    votes.set(best, (votes.get(best) ?? 0) + 1);
  }
  let top = null, n = -1;
  for (const [f, c] of votes) if (c > n) { top = f; n = c; }
  return top;
}
