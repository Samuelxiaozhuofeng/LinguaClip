// In-app QR scanner for the desktop pairing code (docs/sync.md §6). The camera goes through
// getUserMedia (Android WebView asks for the CAMERA permission); frames are read with jsQR,
// loaded only when the scanner opens. Only a LinguaClip pairing code ends the scan; any
// other QR is ignored. The camera is released on success, close, or the app going to the background.
import React, { useEffect, useRef, useState } from 'react';
import { useT } from '../../utils/i18n';
import { decodePairBundle } from '../../utils/pairBundle';

const FRAME_MS = 200;
const MAX_SIDE = 900; // centre square is downscaled to this before decoding

export const PairScanner: React.FC<{ onResult: (code: string) => void; onCancel: () => void }> = ({ onResult, onCancel }) => {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<'starting' | 'live' | 'error'>('starting');
  const cbs = useRef({ onResult, onCancel });
  cbs.current = { onResult, onCancel };

  useEffect(() => {
    let done = false;
    let stream: MediaStream | null = null;
    let timer = 0;
    const release = () => {
      done = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach(tr => tr.stop());
      stream = null;
    };
    // Only once the camera is live: the first-time permission dialog also hides the page (the
    // activity pauses), and closing then would drop the stream the user is about to allow.
    const onHidden = () => { if (document.hidden && !done && stream) { release(); cbs.current.onCancel(); } };
    document.addEventListener('visibilitychange', onHidden);

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera api');
        const [{ default: jsQR }, s] = await Promise.all([
          import('jsqr'),
          navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }),
        ]);
        if (done) { s.getTracks().forEach(tr => tr.stop()); return; }
        stream = s;
        const video = videoRef.current;
        if (!video) { release(); return; }
        video.srcObject = s;
        await video.play().catch(() => {});
        if (done) return;
        setState('live');
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const tick = () => {
          if (done) return;
          const vw = video.videoWidth, vh = video.videoHeight;
          if (ctx && vw && vh) {
            const side = Math.min(vw, vh);
            const out = Math.round(side * Math.min(1, MAX_SIDE / side));
            canvas.width = out; canvas.height = out;
            ctx.drawImage(video, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, out, out);
            const hit = jsQR(ctx.getImageData(0, 0, out, out).data, out, out, { inversionAttempts: 'attemptBoth' });
            if (hit?.data && decodePairBundle(hit.data)) {
              release();
              cbs.current.onResult(hit.data.trim());
              return;
            }
          }
          timer = window.setTimeout(tick, FRAME_MS);
        };
        tick();
      } catch {
        if (!done) { release(); setState('error'); }
      }
    })();

    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      release();
    };
  }, []);

  if (state === 'error') {
    return <p role="alert" data-testid="pair-scan-error" className="text-[13px] text-accent leading-relaxed">{t('pair.scanNoCamera')}</p>;
  }
  return (
    <div className="flex flex-col gap-2" data-testid="pair-scanner">
      <div className="relative w-full aspect-square rounded-2xl overflow-hidden bg-black">
        <video ref={videoRef} muted playsInline className="absolute inset-0 w-full h-full object-cover" />
        <div className="absolute inset-[12%] rounded-xl border-2 border-white/80 pointer-events-none" aria-hidden />
        {state === 'starting' && (
          <p className="absolute inset-0 flex items-center justify-center text-[14px] text-white/90">{t('pair.scanStarting')}</p>
        )}
      </div>
      <p className="text-[13px] text-mute leading-relaxed">{t('pair.scanHint')}</p>
    </div>
  );
};
