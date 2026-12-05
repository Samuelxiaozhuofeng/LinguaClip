// 手机端看图练习与图片复习卡共用发音入口：安卓走辅音轨（忽略视频原声设置），网页版走浏览器朗读。
import { useEffect, useState } from 'react';
import type { DictLang } from '../../utils/dictionary';
import { speakWordAux, stopWordAux, WORD_PLATFORM } from '../platform/wordPlatform';

const BCP47: Record<DictLang, string> = {
  en: 'en-US',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ja: 'ja-JP',
  no: 'nb-NO',
};

function matchesLang(voiceLang: string, target: DictLang): boolean {
  const norm = voiceLang.trim().toLowerCase().replace(/_/g, '-');
  const head = norm.split('-')[0];
  if (target === 'no') return head === 'no' || head === 'nb' || head === 'nn';
  return head === target;
}

export function findBrowserVoice(lang: DictLang | null): SpeechSynthesisVoice | null {
  if (!lang || typeof speechSynthesis === 'undefined') return null;
  let voices: SpeechSynthesisVoice[] = [];
  try {
    voices = speechSynthesis.getVoices() ?? [];
  } catch {
    return null;
  }
  const exact = voices.find(v => v.lang && matchesLang(v.lang, lang) && v.localService);
  return exact ?? voices.find(v => v.lang && matchesLang(v.lang, lang)) ?? null;
}

export function hasPictureVoice(lang: DictLang | null): boolean {
  if (!lang) return false;
  if (WORD_PLATFORM === 'android') return true;
  return !!findBrowserVoice(lang);
}

export function usePictureVoiceAvailable(lang: DictLang | null): boolean {
  const [avail, setAvail] = useState<boolean>(() => hasPictureVoice(lang));

  useEffect(() => {
    setAvail(hasPictureVoice(lang));
    if (WORD_PLATFORM === 'android' || typeof speechSynthesis === 'undefined') return;
    const update = () => setAvail(hasPictureVoice(lang));
    speechSynthesis.addEventListener?.('voiceschanged', update);
    // Some mobile browsers populate voices a tick after mount without firing voiceschanged.
    const t1 = window.setTimeout(update, 250);
    return () => {
      window.clearTimeout(t1);
      speechSynthesis.removeEventListener?.('voiceschanged', update);
    };
  }, [lang]);

  return avail;
}

export function stopPictureVoice(): void {
  if (WORD_PLATFORM === 'android') {
    stopWordAux();
    return;
  }
  if (typeof speechSynthesis !== 'undefined') {
    try { speechSynthesis.cancel(); } catch { /* ignore */ }
  }
}

export async function speakPictureText(text: string, lang: DictLang | null): Promise<boolean> {
  const cleaned = text.trim();
  if (!cleaned || !lang) return false;
  if (WORD_PLATFORM === 'android') {
    return speakWordAux(cleaned, lang, { ignoreClipMode: true });
  }
  if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
    return false;
  }
  const voice = findBrowserVoice(lang);
  if (!voice) return false;
  try {
    speechSynthesis.cancel();
    return await new Promise<boolean>(resolve => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(ok);
      };
      const u = new SpeechSynthesisUtterance(cleaned);
      u.voice = voice;
      u.lang = voice.lang || BCP47[lang];
      u.onend = () => done(true);
      u.onerror = () => done(false);
      const timer = window.setTimeout(() => done(true), 4500);
      speechSynthesis.speak(u);
    });
  } catch {
    return false;
  }
}
