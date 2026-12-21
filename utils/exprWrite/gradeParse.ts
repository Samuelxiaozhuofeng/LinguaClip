// 「写一句」批改结果的解析（docs/expr-write.md「反馈」结构化批改）：模型输出当不可信纯文本逐字段校验——
// 目标说法 ok / wrong / missing、整句 ok、偏题、先肯定的一句、最少改写、锚在用户原句上的批注、可选再练情境；
// 旧格式（used / usedNote / points）照样能读且绝不臆断成「用错」；ok:true 时旧 points 只当可选润色。缺关键字段、目标用错或有错却没有改法 = 失败（null）。
import { EXPR_MAX_LEVEL } from '../speakDrill/exprModel';
import { gradePicks, type PickItem } from './mining';
import { avoidOf, clampStep, leaks, sceneCore, type Scene, type SceneCore } from './scene';

export type TargetState = 'ok' | 'wrong' | 'missing';
export type MarkKind = 'good' | 'target' | 'error' | 'offtopic' | 'polish' | 'learn';
// at = where `text` sits in the learner's answer (-1: not found there — listed as a note, never marked on the line).
export type Mark = { kind: MarkKind; text: string; at: number; fix: string; why: string };
export type GradePoint = { bad: string; good: string; why: string };
export type Grade = {
  picks?: PickItem[];
  target: TargetState;
  used: boolean; // the target counted as used correctly (what the schedule reads): target === 'ok'
  usedNote: string; ok: boolean; offTopic: boolean; praise: string; fixed: string;
  marks: Mark[]; points: GradePoint[]; note: string;
  retry?: SceneCore; // the teacher's calibrated retry setting (checked: no leak, not the main prompt)
  challengeMet?: boolean; challengeNote?: string; nextTip?: string; // optional: step > 0 twist check & next-step hint
};
type Target = { base: string; text?: string; line?: string };
export type ParseOpts = { target?: Target; step?: number; scene?: Pick<Scene, 'situation' | 'task' | 'partner'> | null; retry?: boolean };

const KINDS: readonly MarkKind[] = ['good', 'target', 'error', 'offtopic', 'polish', 'learn'];
const MAX_MARKS = 6;
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, n) : '');
const bool = (v: unknown): boolean | null => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);
const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
const targetOf = (v: unknown): TargetState | null => (v === 'ok' || v === 'wrong' || v === 'missing' ? v : null);

function readJson(content: string): Record<string, unknown> | null {
  try {
    const fence = content.match(/```(?:json)?\s*([\s\S]*?)```/);
    const m = (fence ? fence[1] : content).match(/\{[\s\S]*\}/);
    const o: unknown = m ? JSON.parse(m[0]) : null;
    return o && typeof o === 'object' && !Array.isArray(o) ? o as Record<string, unknown> : null;
  } catch { return null; }
}

// Marks: plain text only, a known kind, anchored to the first not-yet-used exact occurrence in the answer.
export function readMarks(raw: unknown, answer: string): Mark[] {
  if (!Array.isArray(raw)) return [];
  const taken: [number, number][] = [];
  const out: Mark[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const o = r as Record<string, unknown>;
    const kind = KINDS.find(k => k === o.kind);
    const text = clip(o.text, 120), fix = clip(o.fix, 120), why = clip(o.why, 160);
    if (!kind || (!text && !fix) || (!why && !fix && kind !== 'good' && kind !== 'target')) continue;
    let at = -1;
    for (let from = 0; text && (at = answer.indexOf(text, from)) >= 0; from = at + 1) {
      if (!taken.some(([a, b]) => at < b && at + text.length > a)) break;
    }
    if (at >= 0) taken.push([at, at + text.length]);
    out.push({ kind, text, at, fix: same(fix, text) ? '' : fix, why });
    if (out.length === MAX_MARKS) break;
  }
  return out;
}

const pointsOf = (raw: unknown): GradePoint[] => (Array.isArray(raw) ? raw : [])
  .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && !Array.isArray(p))
  .map(p => ({ bad: clip(p.bad, 80), good: clip(p.good, 80), why: clip(p.why, 140) }))
  .filter(p => p.good || p.why).slice(0, 4);

// Valid = an explicit target verdict (new "target", or old "used") AND "ok"; not ok or the target used wrongly = a usable fix
// (a corrected sentence that differs from the answer, or a mark / point that says what to write instead). Anything less = failed.
export function parseGrade(content: string, answer = '', opts: ParseOpts = {}): Grade | null {
  const r = readJson(content);
  if (!r) return null;
  const ok = bool(r.ok);
  const legacyUsed = bool(r.used);
  const target = targetOf(r.target) ?? (legacyUsed === null ? null : legacyUsed ? 'ok' : 'missing'); // old shape: never guessed as "wrong"
  if (target === null || ok === null) return null;
  const fixed = clip(r.fixed, 400);
  const marks = readMarks(r.marks, answer);
  const points = pointsOf(r.points);
  // Old points: errors only when the whole answer was not ok; with "ok": true they were suggestions (optional, pickable, weak retry).
  const legacyMarks: Mark[] = marks.length ? [] : points.filter(p => p.good).map(p => {
    const at = p.bad ? answer.indexOf(p.bad) : -1;
    return { kind: ok ? 'polish' : 'error', text: p.bad, at, fix: p.good, why: p.why };
  });
  const allMarks = [...marks, ...legacyMarks].slice(0, MAX_MARKS);
  const hasFix = (fixed && !same(fixed, answer)) || allMarks.some(m => m.fix && (m.kind === 'error' || m.kind === 'target'));
  if ((!ok || target === 'wrong') && !hasFix) return null;
  const step = clampStep(opts.step);
  const cm = step > 0 ? bool(r.challengeMet) : null;
  const cn = cm !== null ? clip(r.challengeNote, 140) : '';
  const t = opts.target ? { base: opts.target.base, text: opts.target.text ?? opts.target.base, line: opts.target.line } : null;
  const rawTip = step < EXPR_MAX_LEVEL ? clip(r.nextTip, 120) : '';
  const tip = rawTip && !(t && leaks(rawTip, t)) ? rawTip : '';
  const praise = clip(r.praise, 160);
  const retry = !opts.retry && t && r.retry ? sceneCore(r.retry, t, step, [avoidOf(opts.scene as SceneCore | undefined)]) : null;
  const picks = gradePicks(r.picks, ok ? answer : fixed, answer, opts.target);
  return {
    ...(picks.length ? { picks } : {}),
    target, used: target === 'ok', usedNote: clip(r.targetNote ?? r.usedNote, 160), ok,
    offTopic: bool(r.offTopic) === true, praise,
    fixed: ok && target !== 'wrong' ? (fixed && !same(fixed, answer) ? fixed : '') : fixed,
    marks: allMarks, points: ok ? [] : points, note: clip(r.note, 200),
    ...(retry ? { retry } : {}),
    ...(cm !== null ? { challengeMet: cm } : {}), ...(cn ? { challengeNote: cn } : {}), ...(tip ? { nextTip: tip } : {}),
  };
}

// The retry's setting: the teacher's calibrated one, else the backup from the prompt request — never the original prompt.
// null = no 再练 for this item (hidden; the feedback stays as it is).
export function retryScene(g: Grade | null, scene: Scene | null, t: Target, step?: number): SceneCore | null {
  if (!g || !scene) return null;
  const main = avoidOf(scene);
  const tt = { base: t.base, text: t.text ?? t.base, line: t.line };
  for (const c of [g.retry, scene.backup]) {
    const core = c ? sceneCore(c, tt, step, [main]) : null;
    if (core) return core;
  }
  return null;
}

// How strongly to offer 再练: the target used wrongly / not at all, or a real grammar error → a prominent offer under the
// feedback; only off-topic, polish, or all good → just the quiet footer entry.
export const retryStrength = (g: Grade): 'strong' | 'weak' =>
  g.target !== 'ok' || g.marks.some(m => m.kind === 'error' || (m.kind === 'target' && !!m.fix)) ? 'strong' : 'weak';
