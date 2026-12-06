// 看图学词识图与生图配置读写（localStorage `linguaclip_picture_ai`）、主 AI 跟随解析、坐标格式自动选择与地址校验。
import type { AIConfig } from '../../types';
import { getAIConfig, isBadKey, normalizeBaseUrl, providerOf } from '../aiConfig';
import type { VisionEndpoint, VisionProtocol } from '../aiClient';
import type { BoxFormat } from './boxes';
import { GEN_PROTOCOLS, type GenConfig, type GenProtocol } from './gen';

export const STORAGE_KEY_PICTURE_AI = 'linguaclip_picture_ai';

export type VisionBoxMode = 'auto' | BoxFormat;

export interface PictureVisionConfig {
  mode: 'follow' | 'custom';
  model?: string;
  protocol?: VisionProtocol;
  baseUrl?: string;
  apiKey?: string;
  customModel?: string;
  boxFormat?: VisionBoxMode;
}

export interface PictureGenConfig {
  protocol?: GenProtocol;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  size?: string;
  sendResponseFormat?: boolean;
  preset?: string;
  dashscopeAsync?: boolean;
}

export interface PictureAiConfig {
  vision: PictureVisionConfig;
  gen?: PictureGenConfig;
}

const DEFAULT_VISION: PictureVisionConfig = {
  mode: 'follow',
  protocol: 'openai',
  boxFormat: 'auto',
};

const DEFAULT_GEN: PictureGenConfig = {
  protocol: 'openai',
  baseUrl: GEN_PROTOCOLS.openai.defaultBaseUrl,
  sendResponseFormat: false,
};

const VALID_PROTOCOLS = new Set<VisionProtocol>(['openai', 'gemini', 'anthropic']);
const VALID_GEN_PROTOCOLS = new Set<GenProtocol>(['openai', 'gemini', 'chat', 'dashscope', 'flux', 'minimax']);
const VALID_BOX_MODES = new Set<VisionBoxMode>(['auto', 'yxyx-1000', 'xyxy-1000', 'xyxy-px', 'xyxy-01']);

export const VISION_PRESET_URLS: Record<VisionProtocol, string> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  anthropic: 'https://api.anthropic.com/v1',
};

export function getPictureAiConfig(): PictureAiConfig {
  try {
    if (typeof localStorage === 'undefined') return { vision: { ...DEFAULT_VISION } };
    const raw = localStorage.getItem(STORAGE_KEY_PICTURE_AI);
    if (!raw) return { vision: { ...DEFAULT_VISION } };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { vision: { ...DEFAULT_VISION } };
    const v = parsed.vision && typeof parsed.vision === 'object' ? parsed.vision : {};
    const vision: PictureVisionConfig = {
      mode: v.mode === 'custom' ? 'custom' : 'follow',
      ...(typeof v.model === 'string' ? { model: v.model } : {}),
      protocol: VALID_PROTOCOLS.has(v.protocol) ? v.protocol : 'openai',
      ...(typeof v.baseUrl === 'string' ? { baseUrl: v.baseUrl } : {}),
      ...(typeof v.apiKey === 'string' ? { apiKey: v.apiKey } : {}),
      ...(typeof v.customModel === 'string' ? { customModel: v.customModel } : {}),
      boxFormat: VALID_BOX_MODES.has(v.boxFormat) ? v.boxFormat : 'auto',
    };
    return {
      vision,
      ...(parsed.gen && typeof parsed.gen === 'object' && !Array.isArray(parsed.gen)
        ? { gen: parsed.gen as PictureGenConfig }
        : {}),
    };
  } catch {
    return { vision: { ...DEFAULT_VISION } };
  }
}

export function savePictureAiConfig(next: PictureAiConfig): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY_PICTURE_AI, JSON.stringify(next));
  } catch { /* ignore storage quota errors */ }
}

export function patchPictureVisionConfig(patch: Partial<PictureVisionConfig>): PictureAiConfig {
  const cur = getPictureAiConfig();
  const next: PictureAiConfig = { ...cur, vision: { ...cur.vision, ...patch } };
  savePictureAiConfig(next);
  return next;
}

export function patchPictureGenConfig(patch: Partial<PictureGenConfig>): PictureAiConfig {
  const cur = getPictureAiConfig();
  const base: PictureGenConfig = cur.gen ? { ...cur.gen } : { ...DEFAULT_GEN };
  const next: PictureAiConfig = { ...cur, gen: { ...base, ...patch } };
  savePictureAiConfig(next);
  return next;
}

function isLanHost(host: string): boolean {
  if (host === '0.0.0.0' || host === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.lan')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** Validate vision endpoint URL: allows https:// and localhost / 127.0.0.1 / *.ts.net; rejects LAN http://192.168.x.x. */
export function checkVisionUrl(rawUrl: string): 'empty' | 'invalid' | 'lan' | 'insecure' | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'empty';
  let u: URL;
  try { u = new URL(trimmed); } catch { return 'invalid'; }
  if (!u.hostname) return 'invalid';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || (host.length > 7 && host.endsWith('.ts.net') && !host.startsWith('.'))) {
      return null;
    }
    return isLanHost(host) ? 'lan' : 'insecure';
  }
  return 'insecure';
}

/** Choose default box coordinate format from model & protocol (docs/picture.md §2.1). */
export function autoBoxFormat(model: string, protocol: VisionProtocol): BoxFormat {
  const m = model.trim().toLowerCase();
  if (protocol === 'gemini' || /gemini/i.test(m)) return 'yxyx-1000';
  if (/qwen[-_]?2\.5[-_]?vl/i.test(m)) return 'xyxy-px';
  if (/qwen[-_]?3[-_]?vl|glm[-_]?4\.?\d*v|glm[-_]?v|doubao[-_].*vision|doubao[-_]seed(?=[-_0-9]|$)/i.test(m)) return 'xyxy-1000';
  return 'yxyx-1000';
}

export function effectiveBoxFormat(endpoint: Pick<VisionEndpoint, 'model' | 'protocol'>, cfg: PictureAiConfig = getPictureAiConfig()): BoxFormat {
  const mode = cfg.vision.boxFormat;
  if (mode && mode !== 'auto') return mode;
  return autoBoxFormat(endpoint.model, endpoint.protocol);
}

/** Resolve the active vision endpoint (either following main AI or custom vision config). */
export function resolveVisionEndpoint(
  picCfg: PictureAiConfig = getPictureAiConfig(),
  mainCfg: AIConfig = getAIConfig(),
): VisionEndpoint | null {
  const v = picCfg.vision;
  if (v.mode === 'custom') {
    const protocol: VisionProtocol = v.protocol ?? 'openai';
    const baseUrl = normalizeBaseUrl(v.baseUrl) || (protocol === 'openai' ? '' : VISION_PRESET_URLS[protocol]);
    const apiKey = v.apiKey?.trim() ?? '';
    const model = v.customModel?.trim() ?? '';
    if (!apiKey || isBadKey(apiKey) || !model || !baseUrl) return null;
    if (checkVisionUrl(baseUrl) !== null) return null;
    return { protocol, baseUrl, apiKey, model };
  }

  const baseUrl = normalizeBaseUrl(mainCfg.baseUrl);
  const apiKey = mainCfg.apiKey?.trim() ?? '';
  const model = v.model?.trim() || mainCfg.tiers?.fast?.trim() || mainCfg.model?.trim() || '';
  if (!apiKey || isBadKey(apiKey) || !baseUrl || !model) return null;
  if (checkVisionUrl(baseUrl) !== null) return null;

  const prov = providerOf(mainCfg);
  const protocol: VisionProtocol =
    prov === 'gemini' || /generativelanguage\.googleapis\.com/i.test(baseUrl)
      ? 'gemini'
      : prov === 'claude' || /^https:\/\/api\.anthropic\.com(\/|$)/i.test(baseUrl)
        ? 'anthropic'
        : 'openai';

  return { protocol, baseUrl, apiKey, model };
}

export function isVisionReady(
  picCfg: PictureAiConfig = getPictureAiConfig(),
  mainCfg: AIConfig = getAIConfig(),
): boolean {
  return resolveVisionEndpoint(picCfg, mainCfg) !== null;
}

/** Resolve active image-generation config; returns null if missing key/model or URL violates allowlist. */
export function resolveGenConfig(picCfg: PictureAiConfig = getPictureAiConfig()): GenConfig | null {
  const g = picCfg.gen;
  if (!g) return null;
  const protocol: GenProtocol = g.protocol && VALID_GEN_PROTOCOLS.has(g.protocol) ? g.protocol : 'openai';
  const baseUrl = normalizeBaseUrl(typeof g.baseUrl === 'string' ? g.baseUrl : '') || GEN_PROTOCOLS[protocol].defaultBaseUrl;
  const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : '';
  const model = typeof g.model === 'string' ? g.model.trim() : '';
  if (!apiKey || isBadKey(apiKey) || !model || !baseUrl) return null;
  if (checkVisionUrl(baseUrl) !== null) return null;
  return {
    protocol,
    baseUrl,
    apiKey,
    model,
    ...(typeof g.size === 'string' && g.size.trim() ? { size: g.size.trim() } : {}),
    ...(g.sendResponseFormat === true ? { sendResponseFormat: true } : {}),
    ...(typeof g.preset === 'string' && g.preset.trim() ? { preset: g.preset.trim() } : {}),
    ...(typeof g.dashscopeAsync === 'boolean' ? { dashscopeAsync: g.dashscopeAsync } : {}),
  };
}

/** Resolve credentials for polling an existing async generation task (does not require model; enforces protocol match). */
export function resolveGenPollConfig(
  proto: string,
  picCfg: PictureAiConfig = getPictureAiConfig(),
): Pick<GenConfig, 'protocol' | 'baseUrl' | 'apiKey'> | null {
  if (!VALID_GEN_PROTOCOLS.has(proto as GenProtocol)) return null;
  const protocol = proto as GenProtocol;
  const g = picCfg.gen;
  const configuredProto: GenProtocol = g?.protocol && VALID_GEN_PROTOCOLS.has(g.protocol) ? g.protocol : 'openai';
  if (!g || configuredProto !== protocol) return null;
  const baseUrl = normalizeBaseUrl(typeof g.baseUrl === 'string' ? g.baseUrl : '') || GEN_PROTOCOLS[protocol].defaultBaseUrl;
  const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : '';
  if (!apiKey || isBadKey(apiKey) || !baseUrl) return null;
  if (checkVisionUrl(baseUrl) !== null) return null;
  return { protocol, baseUrl, apiKey };
}

export function isGenReady(picCfg: PictureAiConfig = getPictureAiConfig()): boolean {
  return resolveGenConfig(picCfg) !== null;
}
