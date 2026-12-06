// 卡片库单词行中图片词卡的场景缩略图（带模块级路径缓存，原图不在或加载失败时显示灰底图标占位）。
import React, { useEffect, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { pictureFile, videoSrcFromPath } from '../utils/desktop';

const srcCache = new Map<string, string | null>();

export const CardsPictureThumb: React.FC<{ imageName?: string; alt: string }> = ({ imageName, alt }) => {
  const [src, setSrc] = useState<string | null>(() => (imageName ? (srcCache.get(imageName) ?? null) : null));
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
    if (!imageName) {
      setSrc(null);
      return;
    }
    if (srcCache.has(imageName)) {
      setSrc(srcCache.get(imageName) ?? null);
      return;
    }
    let live = true;
    pictureFile(imageName)
      .then(path => {
        const url = path ? videoSrcFromPath(path) : null;
        if (url) srcCache.set(imageName, url);
        if (live) setSrc(url);
      })
      .catch(() => {
        if (live) setSrc(null);
      });
    return () => { live = false; };
  }, [imageName]);

  if (!src || broken) {
    return (
      <span
        data-cards-pic-thumb="placeholder"
        className="w-11 h-8 rounded-md bg-shade border border-line text-mute shrink-0 flex items-center justify-center"
        title={alt}
      >
        <ImageIcon size={14} />
      </span>
    );
  }

  return (
    <img
      data-cards-pic-thumb="image"
      src={src}
      alt={alt}
      title={alt}
      onError={() => setBroken(true)}
      className="w-11 h-8 rounded-md object-cover border border-line bg-shade shrink-0"
    />
  );
};
