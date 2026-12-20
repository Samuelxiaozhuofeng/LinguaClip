// 「我的表达」一条的详情（docs/sentence-mining.md「我的表达（C）」）：在哪见过（最多 5 处，原句里标出这个说法；
// 只有声音曝光严格覆盖这一行时才给「回听」，只放声音、不出画面、不写曝光 / 进度 / 时长）、用过几次、
// 单练、不再推荐 / 恢复推荐、移出 / 恢复、彻底删除（点两次，不弹窗）。改动失败给一句可重试的提示。
import React, { useEffect, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { deleteExprForGood, setExprFlag } from '../utils/speakDrill/exprStore';
import { loadMaterials, recordNames, seenNow } from '../utils/speakDrill/exprMaterials';
import { placeOf, type ExprMaterial, type Place } from '../utils/speakDrill/exprRound';
import { playClipOn } from '../utils/speakDrill/turnPlayback';
import { exprLevel, type Expr, type ExprLog, type ExprSource } from '../utils/speakDrill/exprModel';

const placeNow = (s: ExprSource, m: ExprMaterial | undefined) => placeOf(s, m, m ? seenNow(m.id, { srt: m.srt, media: m.media }, ['sound']) : []);

export const MyExprDetail: React.FC<{ expr: Expr; log: ExprLog | undefined; busy: boolean; onPractice: () => void; onGone: () => void }> = ({ expr, log, busy, onPractice, onGone }) => {
  const t = useT();
  const [places, setPlaces] = useState<Place[] | null>(null);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [sure, setSure] = useState(false);
  const [fail, setFail] = useState(false);
  const player = useRef<{ el: HTMLAudioElement; ac: AbortController } | null>(null);

  useEffect(() => {
    let live = true;
    Promise.all([loadMaterials(expr.sources.map(s => s.videoId), false), recordNames()]).then(([mats, n]) => {
      if (!live) return;
      setNames(n);
      setPlaces(expr.sources.map(s => placeNow(s, mats.get(s.videoId))));
    }).catch(e => { console.error(e); if (live) setPlaces(expr.sources.map(s => placeNow(s, undefined))); });
    return () => { live = false; };
  }, [expr.sources]);
  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps

  function stop() {
    const p = player.current;
    player.current = null;
    if (!p) return;
    p.ac.abort();
    p.el.pause();
    p.el.removeAttribute('src');
    p.el.load();
  }
  const listen = (p: Place) => {
    if (!p.clip || !p.src) return;
    stop();
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.src = p.src;
    const ac = new AbortController();
    player.current = { el, ac };
    void playClipOn(el, p.clip, ac.signal).finally(() => { if (player.current?.ac === ac) stop(); });
  };
  const act = (run: Promise<unknown>, after?: () => void) => {
    setFail(false);
    run.then(() => after?.(), e => { console.error(e); setFail(true); });
  };

  const used = log?.entries.filter(e => e.way !== 'skipped').length ?? 0;
  return (
    <div className="px-2.5 pb-3 pt-1 flex flex-col gap-3 text-sm">
      {expr.note && <p className="text-xs text-mute">{expr.note}</p>}
      <div className="flex flex-col gap-1.5">
        <p className="text-xs text-mute">{expr.sources.length ? t('expr.sources') : t('expr.lost')}</p>
        {(places ?? []).map((p, i) => (
          <div key={i} className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="font-serif text-[15px] leading-snug">
                {p.text.slice(0, p.at)}<mark className="bg-accent-soft text-accent-ink rounded px-0.5">{p.text.slice(p.at, p.at + p.len)}</mark>{p.text.slice(p.at + p.len)}
              </p>
              <p className="text-[11px] text-mute truncate">
                {names.get(p.s.videoId) ?? t('expr.sourceGone')}{p.state === 'off' && ` · ${t('expr.sourceOff')}`}{p.state === 'gone' && names.has(p.s.videoId) && ` · ${t('expr.sourceGone')}`}
              </p>
            </div>
            {p.clip && <Btn size="sm" flat onClick={() => listen(p)}><Play size={12} /> {t('expr.play')}</Btn>}
          </div>
        ))}
      </div>
      {(used > 0 || exprLevel(expr) > 0) && (
        <p className="text-xs text-mute">
          {used > 0 ? t('expr.history', { n: used, m: log?.alone ?? 0 }) : ''}
          {used > 0 && exprLevel(expr) > 0 ? ' · ' : ''}
          {exprLevel(expr) > 0 ? t('ew.levelTag', { n: exprLevel(expr) }) : ''}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Btn size="sm" disabled={busy} onClick={onPractice}>{t('expr.practice')}</Btn>
        <Btn size="sm" flat onClick={() => act(setExprFlag(expr.id, 'mute', !expr.mute))}>{t(expr.mute ? 'expr.unmute' : 'expr.mute')}</Btn>
        <Btn size="sm" flat onClick={() => act(setExprFlag(expr.id, 'out', !expr.out))}>{t(expr.out ? 'expr.restore' : 'expr.moveOut')}</Btn>
        <span className="flex-1" />
        <Btn size="sm" flat tone={sure ? 'accent' : 'white'} onBlur={() => setSure(false)}
          onClick={() => { if (!sure) { setSure(true); return; } act(deleteExprForGood(expr.id), onGone); }}>
          {t(sure ? 'expr.deleteSure' : 'expr.delete')}
        </Btn>
      </div>
      {fail && <p role="status" className="text-xs text-mute">{t('expr.failRetry')}</p>}
    </div>
  );
};
