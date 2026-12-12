// 发音服务错误码 → 设置里显示的文案键（docs/tts-providers.md §5）；超时和网络连不上分开说。
import type { DictKey } from '../i18n';
import type { TtsErrorCode } from './types';

export function ttsErrorMessageKey(code: TtsErrorCode): DictKey | null {
  switch (code) {
    case 'auth': return 'tts.errAuth';
    case 'quota': return 'tts.errQuota';
    case 'not_found': return 'tts.errNotFound';
    case 'server': return 'tts.errServer';
    case 'network': return 'tts.errNetwork';
    case 'timeout': return 'tts.errTimeout';
    case 'lan_http': return 'tts.errLanHttp';
    case 'invalid_url': return 'tts.errInvalidUrl';
    case 'unsupported_lang': return 'tts.errUnsupportedLang';
    case 'missing_config': return 'tts.errMissingConfig';
    case 'bad_response': return 'tts.errBadResponse';
    default: return null;
  }
}
