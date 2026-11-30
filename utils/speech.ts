import { synthesizeSpeech } from './desktop';

// Clean read-aloud for "break it down": Edge's neural voices first, the Mac's
// own speech synthesis when that fails. One clip plays at a time.

export const VOICES: Record<string, string> = {
  en: 'en-US-JennyNeural',
  es: 'es-ES-ElviraNeural',
  fr: 'fr-FR-DeniseNeural',
  de: 'de-DE-KatjaNeural',
  it: 'it-IT-ElsaNeural',
  pt: 'pt-BR-FranciscaNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
  no: 'nb-NO-PernilleNeural',
  nb: 'nb-NO-PernilleNeural',
};

// Second distinct Edge neural voice per language for dual-host AI dialogues (A/B).
export const VOICES_B: Record<string, string> = {
  en: 'en-US-GuyNeural',
  es: 'es-ES-AlvaroNeural',
  fr: 'fr-FR-HenriNeural',
  de: 'de-DE-ConradNeural',
  it: 'it-IT-DiegoNeural',
  pt: 'pt-BR-AntonioNeural',
  ja: 'ja-JP-KeitaNeural',
  ko: 'ko-KR-InJoonNeural',
  zh: 'zh-CN-YunxiNeural',
  no: 'nb-NO-FinnNeural',
  nb: 'nb-NO-FinnNeural',
};

export function voicePairFor(lang: string): [string, string] {
  const key = lang.trim().toLowerCase().split(/[-_]/)[0];
  return [VOICES[key] ?? VOICES.en, VOICES_B[key] ?? VOICES_B.en];
}

export type Clip = { text: string; lang: string; url: string | null };

export async function loadClip(text: string, lang: string, voiceOverride?: string): Promise<Clip> {
  const voice = voiceOverride || VOICES[lang];
  const bytes = voice ? await synthesizeSpeech(text, voice) : null;
  const url = bytes ? URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' })) : null;
  return { text, lang, url };
}

export function releaseClip(clip: Clip) {
  if (clip.url) URL.revokeObjectURL(clip.url);
}

let playing: HTMLAudioElement | null = null;

export function stopClip() {
  playing?.pause();
  playing = null;
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
}

export function playClip(clip: Clip, onEnd?: () => void) {
  stopClip();
  if (clip.url) {
    const el = new Audio(clip.url);
    playing = el;
    el.onended = () => { if (playing === el) playing = null; onEnd?.(); };
    el.onerror = () => { if (playing === el) playing = null; onEnd?.(); };
    el.play().catch(() => { if (playing === el) playing = null; onEnd?.(); });
    return;
  }
  if (typeof speechSynthesis === 'undefined') { onEnd?.(); return; }
  const u = new SpeechSynthesisUtterance(clip.text);
  u.lang = clip.lang;
  u.onend = () => onEnd?.();
  u.onerror = () => onEnd?.();
  speechSynthesis.speak(u);
}
