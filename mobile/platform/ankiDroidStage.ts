// 安卓 AnkiDroid 导出临时语音与图片落盘的 Tauri 命令封装（仅由 Android 侧 ankiDroidExport / ankiDroidPicture 引用，不进 PWA 构建）。
import { invoke } from '@tauri-apps/api/core';
import { arrayBufferToBase64 } from './wordPlatform';

/** Stage voice bytes inside Android app tts-cache so AnkiDroidBridge.addMedia can share them via FileProvider. */
export async function stageAndroidAnkiVoice(bytes: ArrayBuffer, ext: string): Promise<string> {
  const { ownDir } = await invoke<{ ownDir: string }>('android_paths');
  const rand = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(rand);
  } else {
    for (let i = 0; i < 32; i++) rand[i] = Math.floor(Math.random() * 256);
  }
  const key = Array.from(rand, b => b.toString(16).padStart(2, '0')).join('');
  const safeExt = ext.toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp3';
  await invoke('tts_cache_put', { key, ext: safeExt, b64: arrayBufferToBase64(bytes) });
  return `${ownDir}/tts-cache/${key}.${safeExt}`;
}

/** Stage a JPEG base64 image inside Android app filesDir so AnkiDroidBridge.addMedia can grant FileProvider access. */
export async function stageAndroidAnkiImageFile(jpegB64: string): Promise<string> {
  const [{ ownDir }, imported] = await Promise.all([
    invoke<{ ownDir: string }>('android_paths'),
    invoke<{ name: string }>('picture_import_bytes', { b64: jpegB64 }),
  ]);
  return `${ownDir}/images/${imported.name}`;
}
