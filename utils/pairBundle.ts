// Desktop → phone pairing code that can also carry the AI and transcription settings
// (docs/sync.md §6). Still a v1 `linguaclip-sync://` code: the WebDAV fields stay where
// old phones read them, the AI part rides in optional `k` (AI config) / `r` (transcription
// keys). Keys only ever travel inside this code / QR, never through WebDAV.
import type { AIConfig, AIProfile, AiThinking, AiTiers } from '../types';
import { AI_FEATURES, AI_PRESETS, DEFAULT_PROMPT, getAIConfig, isBadKey, normalizeBaseUrl, providerOf, saveAIConfig, setCachedModels } from './aiConfig';
import { isThinkingLevel } from './aiThinking';
import { getTranscribeConfig, saveTranscribeConfig, type TranscribeConfig, type TranscribeMode } from './transcribeConfig';
import { PAIR_PREFIX, base64UrlToUtf8, decodePairCode, pairPayload, utf8ToBase64Url, type PairConfig } from './syncConfig';

type Provider = NonNullable<AIConfig['provider']>;
const PROVIDERS: Provider[] = ['openai', 'claude', 'gemini', 'custom'];
const TIERS: (keyof AiTiers)[] = ['fast', 'tutor', 'batch'];
const FLAGS = ['autoBreakdown', 'breakdownSounds', 'autoCloze', 'autoKeywords', 'autoPhrases', 'jaSegmentAi'] as const;
const CLOUD_MODES: Exclude<TranscribeMode, 'local'>[] = ['cloud', 'bailian', 'custom'];

/** The transcription part: only the cloud keys the desktop actually filled in, plus its mode. */
export type PairTranscribe = Partial<Pick<TranscribeConfig, 'groqKey' | 'bailianKey' | 'customUrl' | 'customKey' | 'customModel'>> & { mode?: TranscribeMode };
export type PairBundle = { sync: PairConfig | null; ai: Partial<AIConfig> | null; tr: PairTranscribe | null };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const fullStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);

function strMap<K extends string>(v: unknown, keys: readonly K[]): Partial<Record<K, string>> | undefined {
  if (!isObj(v)) return undefined;
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) { const s = str(v[k]); if (s !== undefined) out[k] = s; }
  return Object.keys(out).length ? out : undefined;
}

function cleanThinking(v: unknown): AiThinking | undefined {
  if (!isObj(v)) return undefined;
  const out: AiThinking = {};
  for (const k of TIERS) { const x = v[k]; if (isThinkingLevel(x)) out[k] = x; }
  return Object.keys(out).length ? out : undefined;
}

function cleanProfile(v: unknown): AIProfile | undefined {
  if (!isObj(v)) return undefined;
  const p: AIProfile = {
    baseUrl: fullStr(v.baseUrl)?.trim(), apiKey: fullStr(v.apiKey)?.trim(), model: fullStr(v.model)?.trim(), segmentModel: fullStr(v.segmentModel)?.trim(),
    featureModels: strMap(v.featureModels, AI_FEATURES), tiers: strMap(v.tiers, TIERS), thinking: cleanThinking(v.thinking),
  };
  if (p.apiKey && isBadKey(p.apiKey)) p.apiKey = undefined;
  const kept = Object.fromEntries(Object.entries(p).filter(([, x]) => x !== undefined)) as AIProfile;
  return Object.keys(kept).length ? kept : undefined;
}

/** Whitelist an AI config (either side): known fields of the right type, no fetched model lists. */
export function cleanAiForPair(v: unknown): Partial<AIConfig> | null {
  if (!isObj(v)) return null;
  const out: Partial<AIConfig> = {};
  if (PROVIDERS.includes(v.provider as Provider)) out.provider = v.provider as Provider;
  for (const k of ['baseUrl', 'apiKey', 'model', 'segmentModel'] as const) { const s = fullStr(v[k])?.trim(); if (s) out[k] = s; }
  const prompt = fullStr(v.promptTemplate);
  if (prompt && prompt !== DEFAULT_PROMPT) out.promptTemplate = prompt;
  if (typeof v.temperature === 'number' && Number.isFinite(v.temperature)) out.temperature = v.temperature;
  if (typeof v.dailyTokenCap === 'number' && Number.isFinite(v.dailyTokenCap) && v.dailyTokenCap > 0) out.dailyTokenCap = v.dailyTokenCap;
  for (const k of FLAGS) if (typeof v[k] === 'boolean') out[k] = v[k] as boolean;
  const fm = strMap(v.featureModels, AI_FEATURES); if (fm) out.featureModels = fm;
  const tiers = strMap(v.tiers, TIERS); if (tiers) out.tiers = tiers;
  const thinking = cleanThinking(v.thinking); if (thinking) out.thinking = thinking;
  if (isObj(v.limits)) {
    const lim: NonNullable<AIConfig['limits']> = {};
    for (const k of ['segment', 'breakdown', 'cloze'] as const) {
      const n = v.limits[k];
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) lim[k] = n;
    }
    if (Object.keys(lim).length) out.limits = lim;
  }
  if (isObj(v.profiles)) {
    const profiles: NonNullable<AIConfig['profiles']> = {};
    for (const id of PROVIDERS) { const p = cleanProfile(v.profiles[id]); if (p) profiles[id] = p; }
    if (Object.keys(profiles).length) out.profiles = profiles;
  }
  // A key the desktop itself rejects (aiConfig.isBadKey) must not replace a working phone setup.
  return out.apiKey && !isBadKey(out.apiKey) && normalizeBaseUrl(out.baseUrl) ? out : null;
}

/** Whitelist the transcription part: non-empty cloud keys only (a custom key needs its address). */
export function cleanTranscribeForPair(v: unknown): PairTranscribe | null {
  if (!isObj(v)) return null;
  const out: PairTranscribe = {};
  const groq = fullStr(v.groqKey)?.trim(); if (groq) out.groqKey = groq;
  const bailian = fullStr(v.bailianKey)?.trim(); if (bailian) out.bailianKey = bailian;
  const cUrl = fullStr(v.customUrl)?.trim(), cKey = fullStr(v.customKey)?.trim();
  if (cUrl && cKey) {
    out.customUrl = cUrl; out.customKey = cKey;
    const cModel = fullStr(v.customModel)?.trim(); if (cModel) out.customModel = cModel;
  }
  if (!out.groqKey && !out.bailianKey && !out.customKey) return null;
  if (v.mode === 'local' || CLOUD_MODES.includes(v.mode as never)) out.mode = v.mode as TranscribeMode;
  return out;
}

/** Build a pairing code. Throws when there is nothing to send. */
export function encodePairBundle(parts: { sync?: PairConfig | null; ai?: AIConfig | null; tr?: TranscribeConfig | null }): string {
  const ai = parts.ai ? cleanAiForPair(parts.ai) : null;
  const tr = parts.tr ? cleanTranscribeForPair(parts.tr) : null;
  if (!parts.sync && !ai && !tr) throw new Error('empty pairing code');
  const payload = { ...(parts.sync ? pairPayload(parts.sync) : {}), ...(ai ? { k: ai } : {}), ...(tr ? { r: tr } : {}) };
  return PAIR_PREFIX + utf8ToBase64Url(JSON.stringify(payload));
}

/** Read a pairing code. A broken AI / transcription part is dropped; null when nothing usable is left. */
export function decodePairBundle(raw: string): PairBundle | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PAIR_PREFIX)) return null;
  const text = base64UrlToUtf8(trimmed.slice(PAIR_PREFIX.length).replace(/\s+/g, ''));
  let obj: unknown = null;
  try { obj = text ? JSON.parse(text) : null; } catch { obj = null; }
  if (!isObj(obj)) return null;
  const sync = obj.u !== undefined || obj.url !== undefined ? decodePairCode(trimmed) : null;
  const ai = cleanAiForPair(obj.k);
  const tr = cleanTranscribeForPair(obj.r);
  return sync || ai || tr ? { sync, ai, tr } : null;
}

/** Whether this machine has AI or transcription settings worth sending. */
export const pairableSecrets = (): { ai: AIConfig | null; tr: TranscribeConfig | null } => {
  const ai = getAIConfig(), tr = getTranscribeConfig();
  return { ai: cleanAiForPair(ai) ? ai : null, tr: cleanTranscribeForPair(tr) ? tr : null };
};

/** One-line summary: "OpenAI · gpt-5-mini · Key ••••a1b2". */
export function describeAi(ai: Partial<AIConfig>): string {
  const p = providerOf({ provider: ai.provider, baseUrl: ai.baseUrl });
  const name = p === 'custom' ? normalizeBaseUrl(ai.baseUrl).replace(/^https?:\/\//, '') : AI_PRESETS[p].label;
  const model = ai.tiers?.fast || ai.model || '—';
  return `${name} · ${model} · Key ••••${(ai.apiKey ?? '').trim().slice(-4)}`;
}

/** Which transcription services the part carries, e.g. "Groq · 百炼". */
export function describeTranscribe(tr: PairTranscribe, names: { groq: string; bailian: string; custom: string }): string {
  return [tr.groqKey && names.groq, tr.bailianKey && names.bailian, tr.customKey && names.custom].filter(Boolean).join(' · ');
}

/** Phone side: write what the code carried. AI replaces the phone's whole AI config (user's call);
 *  transcription overwrites only the keys the desktop filled in and switches to a cloud mode that has one. */
export function applyPairSecrets(bundle: Pick<PairBundle, 'ai' | 'tr'>): void {
  if (bundle.ai) {
    const prev = getAIConfig();
    saveAIConfig({ model: '', temperature: 0.7, ...bundle.ai } as AIConfig);
    if (normalizeBaseUrl(prev.baseUrl) !== normalizeBaseUrl(bundle.ai.baseUrl)) setCachedModels([]);
  }
  if (bundle.tr) {
    const tr = bundle.tr;
    const next: TranscribeConfig = { ...getTranscribeConfig() };
    if (tr.groqKey) next.groqKey = tr.groqKey;
    if (tr.bailianKey) next.bailianKey = tr.bailianKey;
    if (tr.customKey && tr.customUrl) {
      next.customUrl = tr.customUrl; next.customKey = tr.customKey;
      if (tr.customModel) next.customModel = tr.customModel;
    }
    const has = (m: TranscribeMode) => (m === 'cloud' ? !!tr.groqKey : m === 'bailian' ? !!tr.bailianKey : m === 'custom' ? !!tr.customKey : false);
    const mode = tr.mode && has(tr.mode) ? tr.mode : CLOUD_MODES.find(has);
    if (mode) next.mode = mode;
    saveTranscribeConfig(next);
  }
}
