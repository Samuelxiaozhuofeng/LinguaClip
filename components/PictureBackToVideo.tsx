// 看图页顶栏「回到原剧 12:34」按钮（仅桌面端可用，响应同步删片并在跳转前复核原视频仍存在，docs/picture.md）。
import React, { useEffect, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import type { PictureSource, VideoRecord } from '../types';
import { isAudioRecord } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { isImage, isTextOnly } from '../utils/mediaKind';
import { formatSnapTime } from '../utils/picture/frameSnap';
import { parseSRT } from '../utils/srtParser';
import { subscribeSyncApplied } from '../utils/syncEngine';
import { getVideoRecord } from '../utils/videoStorage';
import { Btn } from './ui';

export function isJumpableSourceVideo(rec: VideoRecord | null | undefined): rec is VideoRecord {
  return !!rec
    && !isImage(rec)
    && !isTextOnly(rec)
    && !isAudioRecord(rec)
    && !rec.importJob
    && parseSRT(rec.subtitleText).length > 0;
}

interface PictureBackToVideoProps {
  source?: PictureSource;
  onJump?: (record: VideoRecord, sec: number) => void;
}

const PictureBackToVideo: React.FC<PictureBackToVideoProps> = ({ source, onJump }) => {
  const t = useT();
  const [sourceRecord, setSourceRecord] = useState<VideoRecord | null>(null);
  const jumpingRef = useRef(false);
  const mountedRef = useRef(true);
  const videoId = source?.videoId;
  const activeVideoIdRef = useRef<string | undefined>(videoId);
  activeVideoIdRef.current = videoId;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    const refresh = () => {
      if (!videoId) {
        setSourceRecord(null);
        return;
      }
      getVideoRecord(videoId)
        .then(rec => {
          if (!live) return;
          setSourceRecord(isJumpableSourceVideo(rec) ? rec : null);
        })
        .catch(() => {
          if (live) setSourceRecord(null);
        });
    };
    setSourceRecord(null);
    refresh();
    const offSync = subscribeSyncApplied(refresh);
    return () => { live = false; offSync(); };
  }, [videoId]);

  if (!source || !sourceRecord || !onJump) return null;

  const time = formatSnapTime(source.sec);
  const tooltip = [sourceRecord.displayName, time, source.line].filter(Boolean).join(' · ');

  const handleClick = async () => {
    if (jumpingRef.current) return;
    const targetId = source.videoId;
    const targetSec = source.sec;
    jumpingRef.current = true;
    try {
      const fresh = await getVideoRecord(targetId).catch(() => null);
      if (!mountedRef.current || activeVideoIdRef.current !== targetId) return;
      if (!isJumpableSourceVideo(fresh)) {
        setSourceRecord(null);
        return;
      }
      onJump(fresh, targetSec);
    } finally {
      jumpingRef.current = false;
    }
  };

  return (
    <Btn
      size="sm"
      flat
      data-testid="picture-back-to-video"
      title={tooltip}
      onClick={() => { void handleClick(); }}
      className="!text-ink shrink-0"
    >
      <Play size={12} fill="currentColor" className="text-accent shrink-0" />
      <span>{t('picture.backToVideo', { time })}</span>
    </Btn>
  );
};

export default PictureBackToVideo;
