// Phone Settings → Practice toggle for mobile photo/gallery picture capture (default OFF).
import { useEffect, useState } from 'react';
import { getPracticeConfig, subscribePracticeConfig } from '../../utils/storage';

// 手机拍照建图开关（'1' 开启，默认关闭；受桌面同步主开关 pictureWords 约束，仅存本机）。
export const MOBILE_CAPTURE_KEY = 'linguaclip_phone_picture_capture';

const listeners = new Set<() => void>();

export function getMobileCaptureOn(): boolean {
  try {
    return localStorage.getItem(MOBILE_CAPTURE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setMobileCaptureOn(on: boolean): void {
  try {
    if (on) localStorage.setItem(MOBILE_CAPTURE_KEY, '1');
    else localStorage.removeItem(MOBILE_CAPTURE_KEY);
  } catch { /* ignore storage errors */ }
  listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
}

export function subscribeMobileCapturePref(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function isMobileCaptureEnabled(): boolean {
  return getPracticeConfig().pictureWords !== false && getMobileCaptureOn();
}

export function useMobileCaptureEnabled(): boolean {
  const [enabled, setEnabled] = useState<boolean>(isMobileCaptureEnabled);
  useEffect(() => {
    const sync = () => setEnabled(isMobileCaptureEnabled());
    const onVis = () => { if (document.visibilityState === 'visible') sync(); };
    sync();
    const unsubPref = subscribeMobileCapturePref(sync);
    const unsubCfg = subscribePracticeConfig(sync);
    window.addEventListener('storage', sync);
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      unsubPref();
      unsubCfg();
      window.removeEventListener('storage', sync);
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  return enabled;
}
