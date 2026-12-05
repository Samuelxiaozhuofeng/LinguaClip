// 看图学词 AI 生图适配器统一出口：协议分发、异步提交/轮询、模型拉取与提示词构建。
import { chatImage } from '../../aiClient';
import { DEFAULT_DASHSCOPE_BASE, generateDashScopeImage, pollDashScopeImage, submitDashScopeImage } from './dashscope';
import { DEFAULT_FLUX_BASE, generateFluxImage, pollFluxImage, submitFluxImage } from './flux';
import { DEFAULT_GEMINI_BASE, generateGeminiImage, listGeminiModels } from './gemini';
import { DEFAULT_MINIMAX_BASE, generateMinimaxImage } from './minimax';
import { DEFAULT_OPENAI_IMAGE_BASE, generateOpenAiImage, listOpenAiModels } from './openai';
import {
  GenError,
  type GenCallOptions,
  type GenConfig,
  type GenImageResult,
  type GenPollOptions,
  type GenPollResult,
  type GenProtocol,
  type GenProtocolMeta,
  type GenSubmitResult,
  type GenTaskRef,
} from './types';

export * from './types';
export { buildGenPrompt } from './prompt';
export { parseChatImageReply, resolveChatImageReply, type ParsedChatImage } from './chatParse';
export { redactKey, validateGenUrl, downloadImageUrl, decodeBase64Bytes, detectImageMime } from './http';
export {
  DEFAULT_OPENAI_IMAGE_BASE,
  resolveOpenAiImageQuirks,
  buildOpenAiImageRequest,
  generateOpenAiImage,
  listOpenAiModels,
} from './openai';
export {
  DEFAULT_GEMINI_BASE,
  resolveGeminiBaseUrl,
  buildGeminiImageRequest,
  generateGeminiImage,
  listGeminiModels,
} from './gemini';
export {
  DEFAULT_DASHSCOPE_BASE,
  isSyncDashScopeModel,
  resolveDashScopeApiBase,
  submitDashScopeImage,
  pollDashScopeImage,
  generateDashScopeImage,
} from './dashscope';
export {
  DEFAULT_FLUX_BASE,
  submitFluxImage,
  pollFluxImage,
  generateFluxImage,
} from './flux';
export {
  DEFAULT_MINIMAX_BASE,
  buildMinimaxImageRequest,
  generateMinimaxImage,
} from './minimax';

export const GEN_PROTOCOLS: Record<GenProtocol, GenProtocolMeta> = {
  openai: { protocol: 'openai', defaultBaseUrl: DEFAULT_OPENAI_IMAGE_BASE, supportsModels: true, isAsync: false },
  gemini: { protocol: 'gemini', defaultBaseUrl: DEFAULT_GEMINI_BASE, supportsModels: true, isAsync: false },
  chat: { protocol: 'chat', defaultBaseUrl: DEFAULT_OPENAI_IMAGE_BASE, supportsModels: true, isAsync: false },
  dashscope: { protocol: 'dashscope', defaultBaseUrl: DEFAULT_DASHSCOPE_BASE, supportsModels: false, isAsync: true },
  flux: { protocol: 'flux', defaultBaseUrl: DEFAULT_FLUX_BASE, supportsModels: false, isAsync: true },
  minimax: { protocol: 'minimax', defaultBaseUrl: DEFAULT_MINIMAX_BASE, supportsModels: false, isAsync: false },
};

export function supportsRemoteModelList(protocol: GenProtocol): boolean {
  return GEN_PROTOCOLS[protocol]?.supportsModels ?? false;
}

/** 按协议拉取模型列表（不过滤文本/生图模型；不支持远端拉取的协议返回空数组）。 */
export async function listGenModels(
  config: Pick<GenConfig, 'protocol' | 'baseUrl' | 'apiKey'>,
  opts: GenCallOptions = {},
): Promise<string[]> {
  if (config.protocol === 'openai' || config.protocol === 'chat') {
    return listOpenAiModels(config, opts);
  }
  if (config.protocol === 'gemini') {
    return listGeminiModels(config, opts);
  }
  return [];
}

/** 提交一次生图请求：同步协议直接返回图片字节，异步协议返回 taskId/pollUrl 供落盘后再轮询。 */
export async function submitPictureGen(
  config: GenConfig,
  prompt: string,
  opts: GenCallOptions = {},
): Promise<GenSubmitResult> {
  switch (config.protocol) {
    case 'openai':
      return { done: true, ...(await generateOpenAiImage(config, prompt, opts)) };
    case 'gemini':
      return { done: true, ...(await generateGeminiImage(config, prompt, opts)) };
    case 'minimax':
      return { done: true, ...(await generateMinimaxImage(config, prompt, opts)) };
    case 'dashscope':
      return submitDashScopeImage(config, prompt, opts);
    case 'flux':
      return submitFluxImage(config, prompt, opts);
    case 'chat':
      return {
        done: true,
        ...(await chatImage({
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          model: config.model,
          prompt,
          ...opts,
        })),
      };
    default:
      throw new GenError('rejected', 'gen_unsupported_protocol', { detail: String(config.protocol) });
  }
}

/** 轮询异步生图任务进度。 */
export async function pollPictureGen(
  config: Pick<GenConfig, 'protocol' | 'baseUrl' | 'apiKey'>,
  ref: GenTaskRef,
  opts: GenCallOptions = {},
): Promise<GenPollResult> {
  switch (config.protocol) {
    case 'dashscope':
      return pollDashScopeImage(config, ref, opts);
    case 'flux':
      return pollFluxImage(config, ref, opts);
    default:
      throw new GenError('rejected', 'gen_poll_unsupported', { detail: String(config.protocol) });
  }
}

/** 一步完成生图（异步协议自动轮询至拿到图片）。 */
export async function generatePicture(
  config: GenConfig,
  prompt: string,
  opts: GenPollOptions = {},
): Promise<GenImageResult> {
  switch (config.protocol) {
    case 'openai':
      return generateOpenAiImage(config, prompt, opts);
    case 'gemini':
      return generateGeminiImage(config, prompt, opts);
    case 'minimax':
      return generateMinimaxImage(config, prompt, opts);
    case 'dashscope':
      return generateDashScopeImage(config, prompt, opts);
    case 'flux':
      return generateFluxImage(config, prompt, opts);
    case 'chat':
      return chatImage({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: config.model,
        prompt,
        ...opts,
      });
    default:
      throw new GenError('rejected', 'gen_unsupported_protocol', { detail: String(config.protocol) });
  }
}
