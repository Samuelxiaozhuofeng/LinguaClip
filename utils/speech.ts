import { synthesizeSpeech } from './desktop';
import { EDGE_VOICES } from './tts/common';
import { synthesizeTts } from './tts/route';

// Clean read-aloud for "break it down" & speak output: routed through utils/tts/route.ts
// (Edge by default, or user's own TTS key on desktop) unless a specific Edge voiceOverride
// is passed (e.g. StoryStudioModal dual-host preview). Falls back to system speechSynthesis — except when
// the user's own paid TTS failed: then silence, never another voice (docs/tts-providers.md §3).

export const VOICES: Record<string, string> = EDGE_VOICES;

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

// `silent`: no url because the paid service failed — play nothing rather than a different voice.
export type Clip = { text: string; lang: string; url: string | null; silent?: boolean };

export async function loadClip(text: string, lang: string, voiceOverride?: string): Promise<Clip> {
  if (voiceOverride) {
    const bytes = await synthesizeSpeech(text, voiceOverride);
    const url = bytes ? URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' })) : null;
    return { text, lang, url };
  }
  const res = await synthesizeTts(text, lang);
  const url = res.audio ? URL.createObjectURL(new Blob([res.audio.bytes], { type: res.audio.mime })) : null;
  return res.strict && !url ? { text, lang, url, silent: true } : { text, lang, url };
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
  if (clip.silent || typeof speechSynthesis === 'undefined') { onEnd?.(); return; }
  const u = new SpeechSynthesisUtterance(clip.text);
  u.lang = clip.lang;
  u.onend = () => onEnd?.();
  u.onerror = () => onEnd?.();
  speechSynthesis.speak(u);
}
