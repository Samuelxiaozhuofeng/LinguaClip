// Orchestrates client-side image normalization, AI vision object detection, and local-only storage
// (`local:self` in linguaclip_pictures) for phone photo/gallery picture capture.
import { AiError } from '../../utils/aiClient';
import { getAIConfig } from '../../utils/aiConfig';
import type { DictLang } from '../../utils/dictionary';
import { getLang } from '../../utils/i18n';
import { resolveVisionEndpoint } from '../../utils/picture/config';
import { newMobilePictureId } from '../../utils/picture/ids';
import {
  saveLocalPictureScene, type LocalPictureScene, type PictureManifestScene,
} from '../../utils/picture/localCopies';
import { detectPictureImage, PictureVisionError } from '../../utils/picture/vision';
import { normalizeCapturedImage, type NormalizedPicture } from './normalizeImage';

export interface MobileCaptureRequest {
  blob: Blob;
  name?: string;
  lang: DictLang;
  level: 'daily' | 'advanced';
  signal?: AbortSignal;
  now?: number;
  normalize?: (blob: Blob) => Promise<NormalizedPicture>;
  detect?: typeof detectPictureImage;
}

export async function createMobilePictureScene(req: MobileCaptureRequest): Promise<LocalPictureScene> {
  if (req.signal?.aborted) throw new AiError('aborted', 'aborted');
  const endpoint = resolveVisionEndpoint(undefined, getAIConfig());
  if (!endpoint) throw new PictureVisionError('no_config', 'no_config');

  const norm = await (req.normalize ?? normalizeCapturedImage)(req.blob);
  if (req.signal?.aborted) throw new AiError('aborted', 'aborted');

  const detectFn = req.detect ?? detectPictureImage;
  const detected = await detectFn(norm.visionB64, {
    lang: req.lang,
    uiLang: getLang(),
    level: req.level,
    imgW: norm.imgW,
    imgH: norm.imgH,
    endpoint,
    signal: req.signal,
  });

  if (req.signal?.aborted) throw new AiError('aborted', 'aborted');

  const at = req.now ?? Date.now();
  const fallbackName = new Date(at).toISOString().slice(0, 10);
  const sceneName = req.name?.trim() || fallbackName;
  const scene: PictureManifestScene = {
    id: newMobilePictureId(req.lang),
    name: sceneName,
    lang: req.lang,
    level: req.level,
    image: norm.imageName,
    rev: 1,
    items: detected.items.map((it, slot) => ({ ...it, slot })),
  };
  return saveLocalPictureScene(scene, norm.jpegBlob, at);
}
