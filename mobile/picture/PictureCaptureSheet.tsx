// Bottom-sheet UI for capturing a photo or picking from gallery, running AI vision detection,
// and opening PicturePractice on the new local-only scene.
import React, { useEffect, useRef, useState } from 'react';
import { Camera, ImagePlus, Loader2, X } from 'lucide-react';
import { AiError } from '../../utils/aiClient';
import type { DictLang } from '../../utils/dictionary';
import { getLang, useT } from '../../utils/i18n';
import { isVisionReady } from '../../utils/picture/config';
import { PictureVisionError } from '../../utils/picture/vision';
import { useBackClose } from '../backClose';
import { phoneLangName } from '../homeHelpers';
import { isAndroidNative } from '../platform/androidBridge';
import { HOME_PLATFORM, pickAndroidImage } from '../platform/homePlatform';
import { btnPlain, btnPrimary, btnSmall, sheet } from '../ui';
import { CameraCapture } from './CameraCapture';
import { createMobilePictureScene } from './mobileCapture';
import { isMobileCaptureEnabled } from './mobileCapturePref';

const LANG_OPTIONS: readonly DictLang[] = ['en', 'ja', 'fr', 'de', 'es', 'no'];

function defaultCaptureLang(): DictLang {
  try {
    const saved = localStorage.getItem('import_lang') as DictLang | null;
    if (saved && LANG_OPTIONS.includes(saved)) return saved;
  } catch { /* ignore */ }
  return 'en';
}

function captureErrorText(err: unknown, t: ReturnType<typeof useT>): string {
  if (err instanceof PictureVisionError) {
    if (err.code === 'no_config') return t('picture.err.visionNoConfig');
    if (err.code === 'bad_json') return t('picture.err.visionBadJson');
    if (err.code === 'bad_boxes') return t('picture.err.visionBadBoxes');
    return t('picture.err.visionEmpty');
  }
  if (err instanceof AiError) {
    if (err.code === 'aborted') return t('picture.err.aiAborted');
    if (err.code === 'timeout') return t('picture.err.aiTimeout');
    if (err.code === 'daily_cap') return t('picture.err.aiDailyCap');
    if (err.code === 'no_config') return t('picture.err.visionNoConfig');
    return t('pictureMobile.detectFail', { why: err.message });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'picture:restore_pending') return t('pictureMobile.errRestoring');
  if (msg === 'picture:too_large') return t('pictureMobile.errTooLarge');
  if (msg === 'picture:bad_image' || msg === 'picture:empty_image' || msg === 'picture:encode_failed') {
    return t('pictureMobile.errBadImage');
  }
  return t('pictureMobile.detectFail', { why: msg });
}

export const PictureCaptureSheet: React.FC<{
  onClose: () => void;
  onOpenSettings: () => void;
  onCreated: (sceneId: string) => void;
}> = ({ onClose, onOpenSettings, onCreated }) => {
  const t = useT();
  const ui = getLang();
  const android = HOME_PLATFORM === 'android' || isAndroidNative();
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const previewUrlRef = useRef<string | null>(null);

  const [picked, setPicked] = useState<{ blob: Blob; previewUrl: string } | null>(null);
  const [name, setName] = useState('');
  const [lang, setLang] = useState<DictLang>(defaultCaptureLang);
  const [level, setLevel] = useState<'daily' | 'advanced'>('daily');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const aiReady = isVisionReady();

  useBackClose(true, () => {
    if (cameraOpen) return;
    if (busy) {
      abortRef.current?.abort();
      return;
    }
    onClose();
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, []);

  const setBlobPicked = (blob: Blob, defaultName?: string) => {
    if (!mountedRef.current) return;
    setErrMsg('');
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    const previewUrl = URL.createObjectURL(blob);
    previewUrlRef.current = previewUrl;
    setPicked({ blob, previewUrl });
    if (defaultName && !name.trim()) setName(defaultName.slice(0, 60));
  };

  const handleGallery = async () => {
    if (busy) return;
    if (!isMobileCaptureEnabled()) { onClose(); return; }
    if (!android) {
      galleryInputRef.current?.click();
      return;
    }
    try {
      const res = await pickAndroidImage();
      if (!mountedRef.current) return;
      if (res) setBlobPicked(res.blob, res.name);
    } catch (e) {
      if (mountedRef.current) setErrMsg(captureErrorText(e, t));
    }
  };

  const handleCamera = () => {
    if (busy) return;
    if (!isMobileCaptureEnabled()) { onClose(); return; }
    if (android) setCameraOpen(true);
    else cameraInputRef.current?.click();
  };

  const submit = async () => {
    if (!picked || busy) return;
    if (!isMobileCaptureEnabled()) { onClose(); return; }
    setBusy(true);
    setErrMsg('');
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const created = await createMobilePictureScene({
        blob: picked.blob,
        name,
        lang,
        level,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || !mountedRef.current) return;
      onCreated(created.id);
    } catch (e) {
      if (!mountedRef.current) return;
      if (!(e instanceof AiError && e.code === 'aborted')) {
        setErrMsg(captureErrorText(e, t));
      } else {
        setErrMsg(t('pictureMobile.cancelled'));
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('pictureMobile.sheetTitle')}
        data-testid="picture-capture-sheet"
        className="fixed inset-0 z-50 bg-black/40 flex items-end justify-center p-3 pb-[max(16px,env(safe-area-inset-bottom))]"
        onClick={() => { if (!busy) onClose(); }}
      >
        <div
          className={`${sheet} w-full max-w-lg p-5 shadow-xl flex flex-col gap-3.5 max-h-[88vh] overflow-y-auto`}
          onClick={e => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[17px] font-semibold text-ink">{t('pictureMobile.sheetTitle')}</h2>
            <button
              type="button"
              aria-label={t('m.close')}
              disabled={busy}
              onClick={onClose}
              className="w-10 h-10 flex items-center justify-center rounded-full text-mute disabled:opacity-40"
            >
              <X size={18} />
            </button>
          </div>

          <p className="text-[13px] text-mute leading-relaxed">{t('pictureMobile.localOnlyNote')}</p>

          {!aiReady && (
            <div className="rounded-xl bg-accent-soft px-3.5 py-2.5 flex items-center justify-between gap-2">
              <span className="text-[13px] text-accent flex-1">{t('picture.err.visionNoConfig')}</span>
              <button type="button" className={btnSmall} onClick={onOpenSettings}>
                {t('pictureMobile.goSettings')}
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={busy}
              data-testid="picture-capture-camera-btn"
              onClick={handleCamera}
              className="min-h-[48px] px-3 rounded-xl bg-shade text-ink text-[14px] font-medium flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <Camera size={17} />
              <span>{t('pictureMobile.cameraBtn')}</span>
            </button>
            <button
              type="button"
              disabled={busy}
              data-testid="picture-capture-gallery-btn"
              onClick={() => { void handleGallery(); }}
              className="min-h-[48px] px-3 rounded-xl bg-shade text-ink text-[14px] font-medium flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <ImagePlus size={17} />
              <span>{t('pictureMobile.galleryBtn')}</span>
            </button>
          </div>

          {!android && (
            <>
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                data-testid="picture-camera-input"
                className="hidden"
                onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setBlobPicked(f); }}
              />
              <input
                ref={galleryInputRef}
                type="file"
                accept="image/*"
                data-testid="picture-gallery-input"
                className="hidden"
                onChange={e => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) setBlobPicked(f, f.name.replace(/\.[a-z0-9]+$/i, ''));
                }}
              />
            </>
          )}

          {picked && (
            <div className="flex flex-col gap-3">
              <div className="rounded-xl bg-shade border border-line/50 overflow-hidden flex items-center justify-center max-h-44">
                <img src={picked.previewUrl} alt="" className="max-h-44 w-auto object-contain" />
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-[12px] text-mute">{t('pictureMobile.nameLabel')}</span>
                <input
                  type="text"
                  value={name}
                  disabled={busy}
                  data-testid="picture-capture-name"
                  onChange={e => setName(e.target.value)}
                  placeholder={t('pictureMobile.namePlaceholder')}
                  className="h-11 px-3 rounded-xl bg-shade border border-line text-[15px] text-ink placeholder:text-mute outline-none focus:border-ink"
                />
              </label>

              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] text-mute">{t('pictureMobile.langLabel')}</span>
                <div className="flex gap-1.5 overflow-x-auto pb-0.5" role="radiogroup" aria-label={t('pictureMobile.langLabel')}>
                  {LANG_OPTIONS.map(l => (
                    <button
                      key={l}
                      type="button"
                      role="radio"
                      aria-checked={lang === l}
                      disabled={busy}
                      onClick={() => setLang(l)}
                      className={`shrink-0 min-h-[38px] px-3 rounded-full text-[13px] ${lang === l ? 'bg-ink text-inverse font-medium' : 'bg-shade text-ink'}`}
                    >
                      {phoneLangName(l, ui)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] text-mute">{t('pictureMobile.levelLabel')}</span>
                <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-shade" role="radiogroup" aria-label={t('pictureMobile.levelLabel')}>
                  {(['daily', 'advanced'] as const).map(lv => (
                    <button
                      key={lv}
                      type="button"
                      role="radio"
                      aria-checked={level === lv}
                      disabled={busy}
                      onClick={() => setLevel(lv)}
                      className={`min-h-[36px] rounded-[9px] text-[13px] ${level === lv ? 'bg-page text-ink font-medium shadow-card' : 'text-mute'}`}
                    >
                      {t(lv === 'daily' ? 'pictureMobile.levelDaily' : 'pictureMobile.levelAdvanced')}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {errMsg && (
            <p role="alert" data-testid="picture-capture-error" className="text-[13px] text-accent leading-relaxed">
              {errMsg}
            </p>
          )}

          <div className={`grid ${busy ? 'grid-cols-2' : 'grid-cols-1'} gap-2.5 pt-1`}>
            {busy && (
              <button
                type="button"
                data-testid="picture-capture-abort"
                className={btnPlain}
                onClick={() => abortRef.current?.abort()}
              >
                {t('m.cancel')}
              </button>
            )}
            <button
              type="button"
              disabled={!picked || busy || !aiReady}
              data-testid="picture-capture-submit"
              onClick={() => { void submit(); }}
              className={`${btnPrimary} flex items-center justify-center gap-2`}
            >
              {busy && <Loader2 size={16} className="animate-spin" />}
              <span>{t(busy ? 'pictureMobile.detecting' : 'pictureMobile.startDetect')}</span>
            </button>
          </div>
        </div>
      </div>

      {cameraOpen && (
        <CameraCapture
          onPhoto={blob => { setCameraOpen(false); setBlobPicked(blob); }}
          onCancel={() => setCameraOpen(false)}
          onFallbackGallery={() => { setCameraOpen(false); void handleGallery(); }}
        />
      )}
    </>
  );
};
