// Bridges resolved light/dark theme changes to Android's native window and system bars.
import { callAndroid, isAndroidNative } from './androidBridge';

export function syncAndroidTheme(info: { dark: boolean; color: string }): void {
  if (!isAndroidNative()) return;
  void callAndroid('system.setTheme', { dark: info.dark, color: info.color }).catch(e => {
    console.error('[android theme]', e);
  });
}
