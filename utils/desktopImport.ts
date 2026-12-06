// 桌面端导入任务、YouTube 登录与画质大小探测的 Tauri 命令封装（由 utils/desktop.ts 转导出）。
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type ImportTools = { whisper: boolean; youtube: boolean };

export type StartImportArgs = {
  id: string;
  source: string;
  lang: string;
  quality: number;
  engine: string;
  model: string | null;
  gpu: boolean;
  gpuName: string | null;
  apiKey: string | null;
  convert: boolean;
  subs: string | null;
  name: string | null;
};

export const startImportCommand = (args: StartImportArgs): Promise<void> =>
  invoke<void>('start_import', args);

export const cancelImportCommand = (id: string): Promise<void> =>
  invoke<void>('cancel_import', { id });

export const openYouTubeLoginCommand = (): Promise<void> =>
  invoke<void>('open_youtube_login');

export const importToolsCommand = (model: string, gpu: boolean): Promise<ImportTools> =>
  invoke<ImportTools>('import_tools', { model, gpu });

export const probeImportSizesCommand = <T>(url: string): Promise<T> =>
  invoke<T>('probe_import_sizes', { url });

export const onImportProgress = <T>(fn: (payload: T) => void): Promise<UnlistenFn> =>
  listen<T>('import-progress', event => fn(event.payload));
