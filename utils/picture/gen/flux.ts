// 看图学词 FLUX（Black Forest Labs）异步生图适配器：提交取 polling_url 与轮询取 sample。
import {
  DEFAULT_LIST_TIMEOUT_MS,
  downloadImageUrl,
  normalizeGenBaseUrl,
  requestJson,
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

export const DEFAULT_FLUX_BASE = 'https://api.bfl.ai/v1';

interface RawFluxSubmit {
  id?: unknown;
  polling_url?: unknown;
}

interface RawFluxPoll {
  id?: unknown;
  status?: unknown;
  result?: { sample?: unknown };
  error?: unknown;
}

function parseFluxSize(size?: string): Record<string, unknown> {
  const s = size?.trim();
  if (!s) return {};
  const wh = /^(\d+)\s*[x*]\s*(\d+)$/i.exec(s);
  if (wh) return { width: Number(wh[1]), height: Number(wh[2]) };
  if (/^\d+:\d+$/.test(s)) return { aspect_ratio: s };
  return {};
}

export async function submitFluxImage(
  config: GenConfig,
  prompt: string,
  opts: GenCallOptions = {},
): Promise<GenSubmitResult> {
  validateConfigBasic(config, true);
  if (!prompt.trim()) {
    throw new GenError('rejected', 'gen_need_prompt');
  }
  const base = normalizeGenBaseUrl(config.baseUrl) || DEFAULT_FLUX_BASE;
  const model = config.model.trim();
  const submitUrl = base.endsWith(`/${model}`)
    ? base
    : `${base}/${encodeURIComponent(model)}`;

  const json = await requestJson<RawFluxSubmit>(
    submitUrl,
    {
      method: 'POST',
      headers: {
        'x-key': config.apiKey,
        'Content-Type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        prompt,
        ...parseFluxSize(config.size),
      }),
    },
    { ...opts, apiKey: config.apiKey },
  );

  const taskId = typeof json?.id === 'string' ? json.id.trim() : '';
  const rawPollUrl = typeof json?.polling_url === 'string' && json.polling_url.trim()
    ? json.polling_url.trim()
    : (taskId ? `${base.replace(/\/[^/]+$/, '')}/get_result?id=${encodeURIComponent(taskId)}` : '');

  if (!rawPollUrl) {
    throw new GenError('unknown', 'gen_async_no_task', { detail: 'FLUX' });
  }
  const pollUrl = validateGenUrl(rawPollUrl, config.apiKey);
  return { done: false, ...(taskId ? { taskId } : {}), pollUrl };
}

export async function pollFluxImage(
  config: Pick<GenConfig, 'baseUrl' | 'apiKey'>,
  ref: GenTaskRef,
  opts: GenCallOptions = {},
): Promise<GenPollResult> {
  validateConfigBasic({ apiKey: config.apiKey, model: '' }, false);
  const base = normalizeGenBaseUrl(config.baseUrl) || DEFAULT_FLUX_BASE;
  const pollUrl = ref.pollUrl?.trim()
    || (ref.taskId?.trim() ? `${base}/get_result?id=${encodeURIComponent(ref.taskId.trim())}` : '');
  if (!pollUrl) {
    throw new GenError('rejected', 'gen_async_missing_poll', { detail: 'FLUX' });
  }

  const json = await requestJson<RawFluxPoll>(
    pollUrl,
    {
      method: 'GET',
      headers: {
        'x-key': config.apiKey,
        accept: 'application/json',
      },
    },
    { ...opts, apiKey: config.apiKey, defaultTimeoutMs: opts.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS },
  );

  const status = typeof json?.status === 'string' ? json.status.trim() : '';
  const lower = status.toLowerCase();
  if (lower === 'ready') {
    const sample = typeof json?.result?.sample === 'string' ? json.result.sample.trim() : '';
    if (!sample) {
      throw new GenError('unknown', 'gen_missing_url');
    }
    const img = await downloadImageUrl(sample, { ...opts, apiKey: config.apiKey });
    return { done: true, ...img };
  }
  if (lower === 'pending' || lower === 'processing' || lower === 'queued') {
    return { done: false };
  }
  throw new GenError('rejected', 'gen_provider_rejected', { detail: status ? `FLUX (${status})` : 'FLUX' });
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

export async function generateFluxImage(
  config: GenConfig,
  prompt: string,
  opts: GenPollOptions = {},
): Promise<GenImageResult> {
  const submitted = await submitFluxImage(config, prompt, opts);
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
    const polled = await pollFluxImage(config, ref, opts);
    if (polled.done === true && 'bytes' in polled) return { bytes: polled.bytes, mime: polled.mime };
  }
  throw new GenError('unknown', 'gen_poll_timeout');
}
