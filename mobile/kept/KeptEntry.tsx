// 手机首页右上角「标记回听」入口：只在安卓原生、且收到过电脑发来的原声清单（有条目）时出现；手机网页版永远不显示。
import React, { useEffect, useState } from 'react';
import { useT } from '../../utils/i18n';
import { keepPhoneStore, subscribeKeepPhone } from '../../utils/keepPhoneStore';
import { isAndroidNative } from '../platform/androidBridge';
import { KEEP_AUDIO_TO_PHONE_READY } from '../../utils/keepToPhoneGate';

export const KeptEntry: React.FC<{ onOpen: () => void }> = ({ onOpen }) => {
  const t = useT();
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (!KEEP_AUDIO_TO_PHONE_READY || !isAndroidNative()) return; // 总闸关着：入口不出现（已下载的片段留着，复习卡回退照用）
    let alive = true;
    const check = () => {
      keepPhoneStore.copies()
        .then(cs => { if (alive) setHas(cs.some(c => (c.manifest?.items.length ?? 0) > 0)); })
        .catch(() => { /* 读不到就不显示入口 */ });
    };
    check();
    const off = subscribeKeepPhone(check);
    return () => { alive = false; off(); };
  }, []);
  if (!has) return null;
  return (
    <button type="button" data-testid="kept-entry-btn" onClick={onOpen}
      className="min-h-[36px] px-3 rounded-[10px] bg-shade text-ink text-[13px] font-medium">
      {t('keepSync.entry')}
    </button>
  );
};
