// 导入原始错误码识别与多语言文案格式化（记录存原始串，渲染时按当前界面语言翻译；由 utils/importJob.ts 转导出）。
import { t } from './i18n';
import { IS_WINDOWS } from './platform';

// YouTube's bot gate has several wordings; they all mean "cookies missing or stale".
export function isCookieError(raw: string): boolean {
  return /Sign in to confirm|needs to be reloaded|confirm you.re not a bot|not a bot/i.test(raw);
}

// Only the Mac can sign in (its own Chrome profile); Windows has no way yet (docs/youtube.md「登录」).
export const canYouTubeLogin = (raw: string) => isCookieError(raw) && !IS_WINDOWS;

// Records store the RAW error and translate here at render time, so switching
// language re-translates it. Pre-existing records already hold a translated
// sentence; it matches nothing below and falls through unchanged.
export function formatImportError(raw: string): string {
  if (isCookieError(raw)) return t(IS_WINDOWS ? 'import.needCookiesWindows' : 'import.needCookies');
  if (raw.startsWith('missing-model:')) {
    return t('import.missingModel', { name: raw.slice('missing-model:'.length) });
  }
  if (raw.startsWith('missing:')) {
    return t('import.missingTool', { name: raw.slice('missing:'.length) });
  }
  if (raw.startsWith('ytSetup:')) {
    return t('import.failedYtSetup', { detail: raw.slice('ytSetup:'.length) });
  }
  if (raw.startsWith('convertSetup:')) {
    return t('import.failedConvertSetup', { detail: raw.slice('convertSetup:'.length) });
  }
  if (raw.startsWith('setup:')) {
    return t('import.failedSetup', { detail: raw.slice('setup:'.length) });
  }
  if (raw === 'interrupted') return t('import.errorInterrupted'); // markInterruptedJobs
  if (raw === 'podcast:format') return t('import.podcastFormat');
  if (raw === 'bad-lang') return t('import.badLang');
  if (raw.startsWith('download:')) {
    return t('import.failedDownload', { detail: raw.slice('download:'.length) });
  }
  // Codecs our Windows decoder lacks (Opus, AC-3…): the raw text is jargon.
  if (/^extract:.*unsupported codec/.test(raw)) return t('import.extractCodec');
  if (raw === 'extract:no audio track') return t('import.extractNoAudio');
  // Extracted audio far shorter than the sound track, from afconvert and ffmpeg alike.
  const short = /^extract:audio cut short \(([\d.]+)s of ([\d.]+)s\)$/.exec(raw);
  if (short) return t('import.extractCutShort', { got: short[1], want: short[2] });
  if (raw === 'convert:nosubs') return t('import.convertNoSubs');
  if (raw.startsWith('convert:')) return t('import.failedConvert', { detail: raw.slice('convert:'.length) });
  if (raw.startsWith('extract:')) {
    return t('import.failedExtract', { detail: raw.slice('extract:'.length) });
  }
  if (raw === 'cloud:key') return t('import.cloudKey');
  if (raw === 'cloud:toolarge') return t('import.cloudTooLarge');
  if (raw === 'cloud:empty') return t('import.cloudEmpty');
  if (raw.startsWith('cloud:quota:')) return t('import.cloudQuota', { detail: raw.slice('cloud:quota:'.length) });
  if (raw.startsWith('cloud:network:')) return t('import.cloudNetwork', { detail: raw.slice('cloud:network:'.length) });
  if (raw.startsWith('cloud:denied:')) return t('import.cloudDenied', { detail: raw.slice('cloud:denied:'.length) });
  if (raw.startsWith('cloud:')) return t('import.cloudFailed', { detail: raw.slice('cloud:'.length) });
  if (raw === 'transcribe:empty') return t('import.transcribeEmpty');
  if (raw.startsWith('transcribe:')) {
    return t('import.failedTranscribe', { detail: raw.slice('transcribe:'.length) });
  }
  return raw;
}
