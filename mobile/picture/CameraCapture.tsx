// Full-screen in-app rear camera shutter for Android native capture (getUserMedia),
// cleanly stopping media tracks on shutter, close, or backgrounding.
import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../utils/i18n';
import { useBackClose } from '../backClose';
import { btnPlain, btnPrimary } from '../ui';

function startVideoFrameWait(
  v: HTMLVideoElement,
  isAlive: () => boolean,
): { promise: Promise<void>; cancel: () => void } {
  if (v.videoWidth > 0 && v.videoHeight > 0) {
    return { promise: Promise.resolve(), cancel: () => {} };
  }
  let finish!: (err?: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    let settled = false;
    finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      v.removeEventListener('loadedmetadata', onCheck);
      v.removeEventListener('resize', onCheck);
      v.removeEventListener('error', onErr);
      document.removeEventListener('visibilitychange', onHide);
      if (err) reject(err);
      else resolve();
    };
    const onCheck = () => {
      if (!isAlive()) finish(new Error('cancelled'));
      else if (v.videoWidth > 0 && v.videoHeight > 0) finish();
      else if (v.readyState >= 1) finish(new Error('no frame'));
    };
    const onErr = () => finish(new Error('video error'));
    const onHide = () => { if (document.hidden) finish(new Error('hidden')); };
    const timer = window.setTimeout(() => finish(new Error('frame timeout')), 3000);
    v.addEventListener('loadedmetadata', onCheck);
    v.addEventListener('resize', onCheck);
    v.addEventListener('error', onErr);
    document.addEventListener('visibilitychange', onHide);
    if (v.readyState >= 1) onCheck();
  });
  return { promise, cancel: () => finish(new Error('cancelled')) };
}

export const CameraCapture: React.FC<{
  onPhoto: (blob: Blob) => void;
  onCancel: () => void;
  onFallbackGallery: () => void;
}> = ({ onPhoto, onCancel, onFallbackGallery }) => {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const activeRef = useRef(true);
  const [state, setState] = useState<'starting' | 'live' | 'error'>('starting');
  const [capturing, setCapturing] = useState(false);
  const cbs = useRef({ onCancel });
  cbs.current = { onCancel };

  useBackClose(true, onCancel);

  const stopStream = () => {
    streamRef.current?.getTracks().forEach(tr => tr.stop());
    streamRef.current = null;
  };

  useEffect(() => {
    let alive = true;
    let cancelled = false;
    let cancelWait: (() => void) | null = null;
    activeRef.current = true;
    const cancelOnce = () => {
      if (cancelled || !alive) return;
      cancelled = true;
      activeRef.current = false;
      cancelWait?.();
      stopStream();
      cbs.current.onCancel();
    };
    // Only once the camera stream is open: the first-time permission dialog also hides the page
    // (the activity pauses), and closing then would drop the stream the user is about to allow.
    const onHidden = () => {
      if (document.hidden && streamRef.current) cancelOnce();
    };
    document.addEventListener('visibilitychange', onHidden);

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera');
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1600 }, height: { ideal: 1200 } },
          audio: false,
        });
        if (!alive || cancelled) {
          stream.getTracks().forEach(tr => tr.stop());
          return;
        }
        streamRef.current = stream;
        const v = videoRef.current;
        if (!v) { stopStream(); return; }
        v.srcObject = stream;
        const playP = v.play();
        playP.catch(() => {});
        const frameWait = startVideoFrameWait(v, () => alive && !cancelled);
        frameWait.promise.catch(() => {});
        let timeoutId: number | null = null;
        const timeoutP = new Promise<never>((_, reject) => {
          timeoutId = window.setTimeout(() => reject(new Error('play timeout')), 3000);
        });
        timeoutP.catch(() => {});
        cancelWait = () => {
          frameWait.cancel();
          if (timeoutId !== null) {
            window.clearTimeout(timeoutId);
            timeoutId = null;
          }
        };
        try {
          await Promise.race([Promise.all([playP, frameWait.promise]), timeoutP]);
        } finally {
          cancelWait();
        }
        if (!alive || cancelled) {
          stopStream();
          return;
        }
        setState('live');
      } catch {
        stopStream();
        if (alive && !cancelled) {
          activeRef.current = false;
          setState('error');
        }
      }
    })();

    return () => {
      alive = false;
      activeRef.current = false;
      cancelWait?.();
      document.removeEventListener('visibilitychange', onHidden);
      stopStream();
    };
  }, []);

  const snap = async () => {
    const v = videoRef.current;
    if (!v || capturing || !activeRef.current || document.hidden || v.videoWidth <= 0 || v.videoHeight <= 0) return;
    setCapturing(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas');
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(b => (b && b.size > 0 ? resolve(b) : reject(new Error('encode'))), 'image/jpeg', 0.92);
      });
      stopStream();
      if (!activeRef.current || document.hidden) {
        if (document.hidden && activeRef.current) {
          activeRef.current = false;
          cbs.current.onCancel();
        }
        return;
      }
      onPhoto(blob);
    } catch {
      stopStream();
      if (activeRef.current) {
        activeRef.current = false;
        setCapturing(false);
        setState('error');
      }
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('pictureMobile.cameraTitle')}
      data-testid="picture-camera-modal"
      className="fixed inset-0 z-[60] bg-page flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
    >
      <div className="px-4 py-3 flex items-center justify-between border-b border-shade">
        <span className="text-[16px] font-semibold text-ink">{t('pictureMobile.cameraTitle')}</span>
        <button
          type="button"
          aria-label={t('m.close')}
          onClick={onCancel}
          className="w-11 h-11 flex items-center justify-center rounded-full text-ink"
        >
          <X size={20} />
        </button>
      </div>

      {state === 'error' ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-4 px-6 text-center">
          <p role="alert" className="text-[15px] text-ink leading-relaxed">{t('pictureMobile.cameraError')}</p>
          <div className="w-full max-w-xs flex flex-col gap-2.5">
            <button type="button" className={btnPrimary} onClick={onFallbackGallery}>
              {t('pictureMobile.switchToGallery')}
            </button>
            <button type="button" className={btnPlain} onClick={onCancel}>
              {t('m.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex-1 relative bg-shade overflow-hidden flex items-center justify-center">
            <video ref={videoRef} muted playsInline className="w-full h-full object-cover" />
            {state === 'starting' && (
              <p className="absolute text-[14px] text-mute">{t('pictureMobile.cameraStarting')}</p>
            )}
          </div>
          <div className="p-4 flex items-center justify-center gap-3 border-t border-shade">
            <button
              type="button"
              disabled={state !== 'live' || capturing}
              data-testid="picture-camera-shutter"
              onClick={() => { void snap(); }}
              className={`${btnPrimary} w-full max-w-xs`}
            >
              {t('pictureMobile.takePhoto')}
            </button>
          </div>
        </>
      )}
    </div>
  );
};
