// Android 原生导入管线的共享类型定义（分片计划、选文件结果、导入参数与私有目录路径）。
import type { ProbeTracksResult } from '../androidBridge';

export interface CutPiece {
  index: number;
  fromSample: number;
  toSample: number;
  offsetMs: number;
}

export interface TranscribePlan {
  planId: string;
  lang: string;
  pieceSecs: number;
  wavSamples: number;
  pieces: CutPiece[];
  doneIndices: number[];
}

export interface PickedMedia {
  uri: string;
  probe: ProbeTracksResult;
}

export interface PickedSrt {
  name: string;
  text: string;
  count: number;
}

export interface LocalImportArgs {
  uri: string;
  displayName: string;
  trackIndex: number;
  lang: string;
  srtText?: string;
  srtName?: string;
}

export interface AndroidPaths {
  ownDir: string;
  mediaDir: string;
  clipsDir: string;
  tmpDir: string;
}
