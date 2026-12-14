import { aiRouter, getAIConfig } from './aiConfig';
import { AiError, chat } from './aiClient';
import { withAiSlot } from './aiLimit';
import { isOverDailyCap } from './aiUsage';
import { hashSrt } from './aiDrills';
import { readCacheText, removeCacheText, writeCacheText } from './desktop';
import { getLang, subscribeLang, type Lang } from './i18n';
import { keywordLines } from './keywordPrep';
import { detectLang } from './langDetect';
import { getSpeakDrill, subscribePracticeConfig } from './storage';
import { getSyncDeviceId } from './syncConfig';
import {
  batchSig, parsePhraseBatch, parsePhraseCache, parsePhraseWork, phraseBatches, phrasePrompt, srtOf,
  type PhraseBatch, type PhraseWork, type Phrases,
} from './phraseParse';

export {
  INTENTS, PHRASE_PROMPT_VERSION, batchSig, parsePhraseBatch, parsePhraseCache, parsePhraseResponse, parsePhraseWork, parseTurns,
  phraseBatches, phrasePrompt,
  type Intent, type Phrase, type PhraseBatch, type PhraseWork, type Phrases, type Reuse, type Turn,
} from './phraseParse';

// "This episode's phrases" (docs/phrases.md), the job half: one job per record finds them in
// batches of ~400 words (all sent at once, within the AI slots); each batch is written to
// <id>.phrasework.json as it lands, and <id>.phrases.json only once every batch is in. The reader,
// watch and listen pages all share one job (they subscribe; only the reader starts one).

const REQUEST_TIMEOUT_MS = 120_000;
const RETRY_WAIT_MS = 1500;

// This machine agreed to phrases right after import (Settings → AI → "after import"): this
// machine's sync device id. Local only (utils/backup.ts LOCAL_ONLY): a restore, sync or pairing
// never turns paid background calls on elsewhere.
export const PHRASE_IMPORT_KEY = 'linguaclip_phrase_import';

export const phrasesOn = (): boolean => getAIConfig().autoPhrases === true;
export function phraseImportOn(): boolean {
  if (!phrasesOn()) return false;
  let mark: string | null;
  try { mark = localStorage.getItem(PHRASE_IMPORT_KEY); } catch { return false; }
  return !!mark && mark === getSyncDeviceId();
}
export type PhraseMode = 'off' | 'reader' | 'import';
export const phraseMode = (): PhraseMode => (!phrasesOn() ? 'off' : phraseImportOn() ? 'import' : 'reader');
// The AI config half (autoPhrases) is saved by the settings page; this writes this machine's half
// and stops the jobs the new mode no longer allows.
export function setPhraseImport(mode: PhraseMode): void {
  if (mode === 'import') localStorage.setItem(PHRASE_IMPORT_KEY, getSyncDeviceId());
  else localStorage.removeItem(PHRASE_IMPORT_KEY);
  if (mode !== 'import') cancelPhraseJobs(mode === 'off' ? 'all' : 'background');
}

export type PhraseStatus = 'idle' | 'running' | 'ready' | 'empty' | 'limited' | 'failed' | 'cancelled';
// timed: which subtitles (text + times) it is for. unsaved: a write failed, data lives in memory only.
export type PhraseJobState = { timed: string; status: PhraseStatus; unsaved: boolean; data: Phrases | null };

// lang / turns: what it was asked in; once settings differ, it stops (nobody has to reopen anything).
// abort: cuts the request in flight, including a 429 wait before its retry.
type Job = {
  key: string; timed: string; lang: Lang; turns: boolean; background: boolean; urgent: boolean;
  cancelled: boolean; abort: AbortController; promise: Promise<Phrases | null>;
};
const jobs = new Map<string, Job>();
const states = new Map<string, PhraseJobState>();
const listeners = new Map<string, Set<() => void>>();
const queues = new Map<string, Promise<unknown>>(); // per record: its file writes, one at a time
const gone = new Set<string>(); // records being deleted: no new job, no write, ever (ids are never reused)

export const timedOf = (lines: { text: string; startTime: number }[]) => hashSrt(lines.map(l => `${l.startTime}\t${l.text}`).join('\n'));
export const phraseJobState = (recordId: string): PhraseJobState | null => states.get(recordId) ?? null;
export function subscribePhraseJob(recordId: string, fn: () => void): () => void {
  const set = listeners.get(recordId) ?? new Set();
  set.add(fn);
  listeners.set(recordId, set);
  return () => { set.delete(fn); if (!set.size) listeners.delete(recordId); };
}
function setState(recordId: string, s: PhraseJobState | null): void {
  if (s) states.set(recordId, s); else states.delete(recordId);
  listeners.get(recordId)?.forEach(fn => fn());
}

function stopJob(job: Job): void {
  job.cancelled = true;
  job.abort.abort();
}
// Checked before each batch is sent, when its answer lands, and before each write.
function live(recordId: string, job: Job): boolean {
  if (!job.cancelled && (gone.has(recordId) || getLang() !== job.lang || getSpeakDrill() !== job.turns)) stopJob(job);
  return !job.cancelled;
}
// A language / speaking-practice switch stops jobs asked the old way at once — also one waiting out a
// 429 inside chat(), where live() would only run after the retry was already sent.
let watching = false;
function watchSettings(): void {
  if (watching) return;
  watching = true;
  const recheck = () => { for (const [id, job] of jobs) live(id, job); };
  subscribeLang(recheck);
  subscribePracticeConfig(recheck);
}
// Runs after this record's earlier writes; skipped (false) once the job is no longer current.
function enqueue(recordId: string, job: Job, write: () => Promise<void>): Promise<boolean> {
  const next = (queues.get(recordId) ?? Promise.resolve()).then(async () => {
    if (!live(recordId, job)) return false;
    try { await write(); return true; } catch (err) { console.error(err); return false; }
  });
  queues.set(recordId, next);
  return next;
}

const STOPPED = new Error('stopped');
const skipOuterRetry = (err: unknown): boolean =>
  err instanceof AiError && (err.code === 'no_config' || err.code === 'daily_cap' || err.code === 'aborted' || err.code === 'http');

type Line = { text: string; startTime: number };
async function askBatch(lines: Line[], from: number, to: number, job: Job): Promise<PhraseBatch> {
  const { lang, turns, background } = job;
  const { content } = await chat({
    feature: 'keywords',
    messages: [{ role: 'user', content: phrasePrompt(lines, from, to, lang, turns) }],
    timeoutMs: REQUEST_TIMEOUT_MS,
    // After import: under the daily cap. Opened by the user in the reader: not (docs/ai-providers.md).
    ...(background ? { background: true } : {}),
    retries: 1,
    signal: job.abort.signal,
  });
  return parsePhraseBatch(content, lines, from, to, turns);
}

type Outcome = { status: PhraseStatus; unsaved: boolean; data: Phrases | null };

async function run(recordId: string, job: Job, lines: Line[], redo: boolean): Promise<Outcome> {
  const { lang, turns } = job;
  const cancelled: Outcome = { status: 'cancelled', unsaved: false, data: null };
  await queues.get(recordId); // an earlier job's last writes land first
  if (!live(recordId, job)) return cancelled;
  if (!redo) {
    const saved = parsePhraseCache(await readCacheText(recordId, 'phrases').catch(() => null), lines);
    if (!live(recordId, job)) return cancelled;
    if (saved) return { status: saved.items.length ? 'ready' : 'empty', unsaved: false, data: saved };
  }
  if (!lines.length || !aiRouter('keywords')) return { status: 'idle', unsaved: false, data: null };
  const learn = detectLang(lines.map(l => l.text)) ?? '';
  const plan = phraseBatches(lines).map(([from, to]) => ({ from, to, sig: batchSig(lines, from, to, learn, lang, turns) }));
  // Unreadable progress = none (the batches are asked again; a complete file is never touched here).
  const done = parsePhraseWork(await readCacheText(recordId, 'phrasework').catch(() => null), lines, plan, turns);
  if (!live(recordId, job)) return cancelled;
  const work: PhraseWork = { v: 1, lang, turnsAsked: turns, batches: done };
  let limited = false, failed = false, unsaved = false;
  const stop = () => !live(recordId, job) || limited || failed;
  const missing = plan.filter(p => !done.some(d => d.from === p.from));
  await Promise.all(missing.map(p => withAiSlot('cloze', async () => {
    if (stop()) return; // still queued when the cap was hit or a batch failed: not sent
    const ask = () => (stop() ? Promise.reject(STOPPED) : askBatch(lines, p.from, p.to, job));
    try {
      const got = await ask().catch(err => (skipOuterRetry(err) ? Promise.reject(err)
        : new Promise(r => setTimeout(r, RETRY_WAIT_MS)).then(ask)));
      if (!live(recordId, job)) return; // superseded meanwhile: its answer is dropped
      work.batches.push({ ...p, items: got.items, ...(turns ? { turns: got.turns ?? [] } : {}) });
      if (!await enqueue(recordId, job, () => writeCacheText(recordId, 'phrasework', JSON.stringify(work)))) unsaved = true;
    } catch (err) {
      if (err === STOPPED || !live(recordId, job)) return;
      if (err instanceof AiError && err.code === 'daily_cap') limited = true;
      else { failed = true; console.error(err); }
    }
  }, () => job.urgent)));
  if (!live(recordId, job)) return cancelled;
  if (work.batches.length < plan.length) return { status: limited ? 'limited' : 'failed', unsaved, data: null };
  const ordered = plan.map(p => work.batches.find(b => b.from === p.from)!);
  const file: Phrases = { v: 1, srt: srtOf(lines), lang, items: ordered.flatMap(b => b.items) };
  if (turns) file.turns = ordered.flatMap(b => b.turns ?? []);
  // Only a whole file ever goes where sync picks it up; the progress file goes once it is safe.
  if (await enqueue(recordId, job, () => writeCacheText(recordId, 'phrases', JSON.stringify(file)))) {
    await enqueue(recordId, job, () => removeCacheText(recordId, 'phrasework'));
  } else unsaved = true;
  return { status: file.items.length ? 'ready' : 'empty', unsaved, data: file };
}

// The saved file if it fits, else the AI, batch by batch (only the batches not saved yet).
// null = none this time (no AI, cap reached, a batch failed, or superseded): the state says which.
// background: an import job, under the daily cap; joining a running job never lifts that.
// urgent: jumps the AI queue. redo: ignore the complete file (made in another language).
export function preparePhrases(
  recordId: string, subtitleText: string,
  opts: { background?: boolean; urgent?: boolean; redo?: boolean } = {},
): Promise<Phrases | null> {
  if (gone.has(recordId)) return Promise.resolve(null);
  const lines = keywordLines(subtitleText);
  const timed = timedOf(lines);
  const lang = getLang();
  const turns = getSpeakDrill();
  const key = `${timed}\0${lang}\0${turns ? 1 : 0}`;
  const running = jobs.get(recordId);
  if (running && !running.cancelled && running.key === key && !opts.redo) {
    if (opts.urgent) running.urgent = true;
    return running.promise;
  }
  if (running) stopJob(running);
  const job: Job = {
    key, timed, lang, turns, background: !!opts.background, urgent: !!opts.urgent,
    cancelled: false, abort: new AbortController(), promise: Promise.resolve(null),
  };
  watchSettings();
  jobs.set(recordId, job);
  setState(recordId, { timed, status: 'running', unsaved: false, data: null });
  job.promise = run(recordId, job, lines, !!opts.redo)
    .catch(err => { console.error(err); return { status: 'failed', unsaved: false, data: null } as Outcome; })
    .then(out => {
      if (jobs.get(recordId) === job) {
        jobs.delete(recordId);
        if (!gone.has(recordId)) setState(recordId, { timed, ...out });
      }
      return out.data;
    });
  return job.promise;
}

// The reader opening an episode with nothing saved (pro/useEpisodePhrases.ts): joins / starts its job.
// Where this machine chose "after import", that job is the import's, under today's cap — also after a
// restart; cap reached = shown as limited, and only "find them now" (preparePhrases urgent) spends more.
export function openPhraseJob(recordId: string, subtitleText: string): Promise<Phrases | null> {
  const timed = timedOf(keywordLines(subtitleText));
  const background = phraseImportOn();
  // Decided afresh each time: a "used up today" from earlier ends with a raised cap, a new day or "in the reader".
  if (background && !jobs.has(recordId) && isOverDailyCap(getAIConfig())) {
    const st = states.get(recordId);
    if (!(st && st.timed === timed && st.status === 'limited')) setState(recordId, { timed, status: 'limited', unsaved: false, data: null });
    return Promise.resolve(null);
  }
  return preparePhrases(recordId, subtitleText, { urgent: true, background });
}

// Settings turned phrases off (or "after import" off): queued batches are not sent, answers dropped.
export function cancelPhraseJobs(which: 'all' | 'background'): void {
  for (const [id, job] of jobs) {
    if (which === 'background' && !job.background) continue;
    stopJob(job);
    jobs.delete(id);
    setState(id, { timed: job.timed, status: 'cancelled', unsaved: false, data: null });
  }
}

// This episode's subtitles were edited / re-transcribed: its job stops (no more batches, answers
// dropped, nothing written); unlike a deletion, a new job may start right after.
export function cancelPhraseJob(recordId: string): void {
  const job = jobs.get(recordId);
  if (!job) return;
  stopJob(job);
  jobs.delete(recordId);
  setState(recordId, { timed: job.timed, status: 'cancelled', unsaved: false, data: null });
}

// Just the saved file, without asking the AI.
export async function readPhrases(recordId: string, subtitleText: string): Promise<Phrases | null> {
  return parsePhraseCache(await readCacheText(recordId, 'phrases').catch(() => null), keywordLines(subtitleText));
}

// Before a record's files go to the Trash: no new job, the running one stops, and every
// write already queued has finished (or been skipped) — nothing writes a file back later.
export async function forgetPhrases(recordId: string): Promise<void> {
  gone.add(recordId);
  const job = jobs.get(recordId);
  if (job) { stopJob(job); jobs.delete(recordId); }
  setState(recordId, null);
  await queues.get(recordId);
}
