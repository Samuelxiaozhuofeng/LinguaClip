// 看图学词通义万相（阿里云百炼 DashScope）生图适配器：同步直出与异步提交/轮询两用。
import {
  DEFAULT_LIST_TIMEOUT_MS,
  normalizeGenBaseUrl,
  redactKey,
  requestJson,
  resolveImagePayload,
  runWithAbort,
  validateConfigBasic,
  validateGenUrl,
} from './http';
import {
  GenError,
  type GenCallOptions,
  type GenConfig,
  type GenImageResult,
  type GenPollOptions,
  type GenPollResult,
  type GenSubmitResult,
  type GenTaskRef,
} from './types';

export const DEFAULT_DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com/api/v1';

const SYNC_MODEL_RE = /^(?:qwen-image|wan-?2\.[6-9]|z-image)/i;

export function isSyncDashScopeModel(model: string, dashscopeAsync?: boolean): boolean {
  if (typeof dashscopeAsync === 'boolean') return !dashscopeAsync;
  return SYNC_MODEL_RE.test(model.trim());
}

export function resolveDashScopeApiBase(baseUrl?: string): string {
  const raw = normalizeGenBaseUrl(baseUrl);
  if (!raw) return DEFAULT_DASHSCOPE_BASE;
  const stripped = raw
    .replace(/\/services\/aigc\/text2image\/image-synthesis$/, '')
    .replace(/\/services\/aigc\/multimodal-generation\/generation$/, '');
  return stripped.endsWith('/api/v1') ? stripped : `${stripped}/api/v1`;
}

function normalizeDashScopeSize(size?: string): string | undefined {
  const s = size?.trim();
  if (!s) return undefined;
  return /^\d+x\d+$/i.test(s) ? s.replace(/x/i, '*') : s;
}

interface RawDashScopeOutput {
  task_id?: unknown;
  task_status?: unknown;
  code?: unknown;
  message?: unknown;
  results?: { url?: unknown; b64_image?: unknown }[];
  choices?: { message?: { content?: { image?: unknown }[] } }[];
}

interface RawDashScopeResponse {
  output?: RawDashScopeOutput;
  code?: unknown;
  message?: unknown;
}

async function extractDashScopeResult(
  output: RawDashScopeOutput | undefined,
  opts: GenCallOptions & { apiKey?: string },
): Promise<GenImageResult> {
  const choiceContent = output?.choices?.[0]?.message?.content;
  const choiceUrl = Array.isArray(choiceContent)
    ? choiceContent.find(c => typeof c?.image === 'string' && c.image.trim())?.image as string | undefined
    : undefined;
  const resultItem = output?.results?.[0];
  const b64 = typeof resultItem?.b64_image === 'string' ? resultItem.b64_image : undefined;
  const url = typeof resultItem?.url === 'string' ? resultItem.url : choiceUrl;
  return resolveImagePayload({ b64, url }, opts);
}

export async function submitDashScopeImage(
  config: GenConfig,
  prompt: string,
  opts: GenCallOptions = {},
): Promise<GenSubmitResult> {
  validateConfigBasic(config, true);
  if (!prompt.trim()) {
    throw new GenError('rejected', 'gen_need_prompt');
  }
  const apiBase = resolveDashScopeApiBase(config.baseUrl);
  const model = config.model.trim();
  const size = normalizeDashScopeSize(config.size);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
  };

  if (isSyncDashScopeModel(model, config.dashscopeAsync)) {
    const url = validateGenUrl(`${apiBase}/services/aigc/multimodal-generation/generation`, config.apiKey);
    const body = {
      model,
      input: {
        messages: [{ role: 'user', content: [{ text: prompt }] }],
      },
      parameters: {
        ...(size ? { size } : {}),
        watermark: false,
      },
    };
    const json = await requestJson<RawDashScopeResponse>(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      { ...opts, apiKey: config.apiKey },
    );
    const img = await extractDashScopeResult(json?.output, { ...opts, apiKey: config.apiKey });
    return { done: true, ...img };
  }

  const url = validateGenUrl(`${apiBase}/services/aigc/text2image/image-synthesis`, config.apiKey);
  const body = {
    model,
    input: { prompt },
    parameters: {
      n: 1,
      ...(size ? { size } : {}),
    },
  };
  const json = await requestJson<RawDashScopeResponse>(
    url,
    {
      method: 'POST',
      headers: { ...headers, 'X-DashScope-Async': 'enable' },
      body: JSON.stringify(body),
    },
    { ...opts, apiKey: config.apiKey },
  );

  const taskId = typeof json?.output?.task_id === 'string' ? json.output.task_id.trim() : '';
  if (!taskId) {
    throw new GenError('unknown', 'gen_async_no_task', { detail: 'DashScope' });
  }
  const pollUrl = `${apiBase}/tasks/${encodeURIComponent(taskId)}`;
  return { done: false, taskId, pollUrl };
}

export async function pollDashScopeImage(
  config: Pick<GenConfig, 'baseUrl' | 'apiKey'>,
  ref: GenTaskRef,
  opts: GenCallOptions = {},
): Promise<GenPollResult> {
  validateConfigBasic({ apiKey: config.apiKey, model: '' }, false);
  const apiBase = resolveDashScopeApiBase(config.baseUrl);
  const pollUrl = ref.pollUrl?.trim()
    || (ref.taskId?.trim() ? `${apiBase}/tasks/${encodeURIComponent(ref.taskId.trim())}` : '');
  if (!pollUrl) {
    throw new GenError('rejected', 'gen_async_missing_poll', { detail: 'DashScope' });
  }

  const json = await requestJson<RawDashScopeResponse>(
    pollUrl,
    { method: 'GET', headers: { Authorization: `Bearer ${config.apiKey}` } },
    { ...opts, apiKey: config.apiKey, defaultTimeoutMs: opts.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS },
  );

  const status = typeof json?.output?.task_status === 'string'
    ? json.output.task_status.trim().toUpperCase()
    : '';
  if (status === 'SUCCEEDED') {
    const img = await extractDashScopeResult(json?.output, { ...opts, apiKey: config.apiKey });
    return { done: true, ...img };
  }
  if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
    const reason = typeof json?.output?.message === 'string' && json.output.message.trim()
      ? redactKey(json.output.message.trim(), config.apiKey).slice(0, 120)
      : '';
    const detail = reason ? `DashScope (${status}: ${reason})` : `DashScope (${status})`;
    throw new GenError('rejected', 'gen_provider_rejected', { detail });
  }
  return { done: false };
}

function sleepPoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return runWithAbort(
    (s) => new Promise<void>((resolve, reject) => {
      const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
      const t = setTimeout(() => { s.removeEventListener('abort', onAbort); resolve(); }, ms);
      s.addEventListener('abort', onAbort, { once: true });
    }),
    { signal, defaultTimeoutMs: 0 },
  );
}

export async function generateDashScopeImage(
  config: GenConfig,
  prompt: string,
  opts: GenPollOptions = {},
): Promise<GenImageResult> {
  const submitted = await submitDashScopeImage(config, prompt, opts);
  if (submitted.done === true && 'bytes' in submitted) {
    return { bytes: submitted.bytes, mime: submitted.mime };
  }
  const ref: GenTaskRef = {
    taskId: 'taskId' in submitted ? submitted.taskId : undefined,
    pollUrl: 'pollUrl' in submitted ? submitted.pollUrl : undefined,
  };
  const maxPolls = opts.maxPolls ?? 60;
  const intervalMs = opts.pollIntervalMs ?? 2000;
  for (let i = 0; i < maxPolls; i++) {
    if (i > 0) await sleepPoll(intervalMs, opts.signal);
    const polled = await pollDashScopeImage(config, ref, opts);
    if (polled.done === true && 'bytes' in polled) return { bytes: polled.bytes, mime: polled.mime };
  }
  throw new GenError('unknown', 'gen_poll_timeout');
}
