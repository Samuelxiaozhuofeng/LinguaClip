// 素材库多选「保留原声，释放空间 · 批量」（docs/keep-audio.md §6「批量」）：沿用当前筛选，每页 20 行，选本页 / 选全部筛选结果分开；
// 点「开始准备」名单固定（之后筛选变了只提示，不加不减），逐集状态、取消、只重试失败、试听、外部文件手动移走；
// 确认区只列通过校验的确切名单，一次确认只处理这些。状态机在 utils/keepAudioBatch.ts。
import React, { useEffect, useReducer, useRef, useState } from 'react';
import type { VideoRecord } from '../types';
import { Btn } from './ui';
import { useT, type DictKey } from '../utils/i18n';
import { revealInFolder } from '../utils/desktop';
import { createBatch, type Batch, type BatchItem } from '../utils/keepAudioBatch';
import { releaseDeps } from '../utils/keepAudioReleaseRun';
import { needCheckLines } from '../utils/keepAudioPreflight';
import { loadKeepAudio, type KeepAudioRow } from '../utils/keepAudioStore';
import { KeptLineList, LostCardList, fmtBytes } from './KeepReleaseParts';

const PAGE = 20;
const busyStates = new Set(['queued', 'preparing', 'verifying', 'confirming']);

// 跳过 / 失败的具体原因：预检阻塞按文案（带细节），其他失败原样显示错误。
const whyText = (it: BatchItem, t: ReturnType<typeof useT>) => {
  const blocks = it.pf?.blockers ?? [];
  if (it.why === 'done') return t('keepRel.alreadyDone');
  if (blocks.length && it.why === blocks.map(b => b.code).join(',')) {
    return blocks.map(b => t(`keepRel.block_${b.code}` as DictKey, { detail: b.code === 'needCheck' ? String(it.pf!.needCheck.length) : b.detail ?? '' })).join(' ');
  }
  if (it.why?.startsWith('visual')) return `${t('keepRel.failVisual')} (${it.why})`;
  return it.why ?? '';
};

const ItemRow: React.FC<{ it: BatchItem; batch: Batch }> = ({ it, batch }) => {
  const t = useT();
  const [row, setRow] = useState<KeepAudioRow | null>(null);
  const tone = it.state === 'failed' ? 'text-accent' : it.state === 'trashed' || it.state === 'moved' ? 'text-ink' : 'text-mute';
  const trashErr = it.state === 'failed' && it.why?.startsWith('trash:');
  return (
    <li className="px-3 py-2" data-batch-item={it.id} data-batch-state={it.state}>
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">{it.title}</span>
        <span className={`shrink-0 text-xs ${tone}`}>
          {t(`keepRel.st_${it.state}` as DictKey)}
          {it.state === 'preparing' && it.progress ? ` ${it.progress[0]}/${it.progress[1]}` : ''}
          {it.state === 'ready' && it.actualBytes !== undefined ? ` · ${fmtBytes(it.actualBytes)}` : ''}
        </span>
        {(it.state === 'queued' || it.state === 'preparing' || it.state === 'ready') && <Btn size="sm" flat data-batch-cancel={it.id} onClick={() => batch.cancel(it.id)}>{t('keepRel.cancel')}</Btn>}
        {it.state === 'ready' && (
          <Btn size="sm" flat onClick={() => { if (row) setRow(null); else loadKeepAudio(it.id).then(l => { if (l.status === 'ok') setRow(l.row); }).catch(console.error); }}>
            {t('keepRel.linesTitle')}
          </Btn>
        )}
        {(it.state === 'ready' || trashErr) && it.pf?.path && <Btn size="sm" flat onClick={() => batch.manual(it.id)}>{t('keepRel.manual')}</Btn>}
      </div>
      {it.multiTrack && (it.state === 'ready' || it.state === 'trashed' || it.state === 'external') && (
        <p className="mt-0.5 text-xs text-mute" data-batch-multitrack="">{t('keepRel.multiTrack', { n: it.multiTrack.track + 1, count: it.multiTrack.count })}</p>
      )}
      {it.why && (it.state === 'failed' || it.state === 'skipped' || it.state === 'external') && (
        <p className="mt-0.5 text-xs text-mute break-all" data-batch-why="">{whyText(it, t)}</p>
      )}
      {it.state === 'failed' && !!it.pf?.needCheck.length && it.pf.blockers.some(b => b.code === 'needCheck') && (
        <ul className="mt-0.5 ml-4 list-disc text-xs text-mute break-all" data-batch-needcheck="">
          {needCheckLines(it.pf).map((line, i) => <li key={it.pf!.needCheck[i].markId}>{line}</li>)}
        </ul>
      )}
      {it.state === 'external' && it.path && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 select-text break-all text-xs text-mute" data-keep-path="">{it.path}</span>
          <Btn size="sm" onClick={() => { revealInFolder(it.path!).catch(console.error); }}>{t('keepRel.reveal')}</Btn>
          <Btn size="sm" onClick={() => void batch.recheck(it.id)}>{t('keepRel.recheck')}</Btn>
        </div>
      )}
      {it.state === 'ready' && it.pf && <div className="mt-1.5"><LostCardList pf={it.pf} /></div>}
      {row && <div className="mt-2"><KeptLineList row={row} /></div>}
    </li>
  );
};

const KeepReleaseBatch: React.FC<{ records: VideoRecord[]; filterKey: string; onExit: () => void }> = ({ records, filterKey, onExit }) => {
  const t = useT();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [lostAck, setLostAck] = useState(false); // 确认区：有「会没有原声的卡」时要勾过才能处理
  const [page, setPage] = useState(0);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const startedWith = useRef<string | null>(null);
  const pages = Math.max(1, Math.ceil(records.length / PAGE));
  const cur = Math.min(page, pages - 1);
  const pageRows = records.slice(cur * PAGE, cur * PAGE + PAGE);
  useEffect(() => () => { batch?.cancelAll(); }, [batch]);
  const readyKey = batch ? batch.items().filter(i => i.state === 'ready').map(i => i.id).join('|') : '';
  useEffect(() => { setLostAck(false); }, [readyKey]); // 通过名单变了（重试后多了一集）→ 要重新勾

  const toggle = (id: string) => setPicked(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const start = () => {
    const titles = new Map(records.map(r => [r.id, r.displayName]));
    const list = [...picked].map(id => ({ id, title: titles.get(id) ?? id }));
    const b = createBatch(list, releaseDeps(), bump);
    startedWith.current = filterKey;
    setBatch(b);
    void b.run();
  };

  if (!batch) {
    return (
      <section className="rounded-2xl bg-page border border-line shadow-card p-4 space-y-3 text-sm" data-keep-batch="pick">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold text-ink mr-auto">{t('keepRel.batchTitle')}</h2>
          <Btn size="sm" onClick={() => setPicked(s => new Set([...s, ...pageRows.map(r => r.id)]))}>{t('keepRel.pickPage')}</Btn>
          <Btn size="sm" onClick={() => setPicked(new Set(records.map(r => r.id)))}>{t('keepRel.pickAll', { n: records.length })}</Btn>
          <Btn size="sm" flat onClick={() => setPicked(new Set())}>{t('keepRel.pickNone')}</Btn>
        </div>
        <p className="text-xs text-mute">{t('keepRel.batchHint')}</p>
        <ul className="rounded-xl border border-line divide-y divide-line">
          {pageRows.map(r => (
            <li key={r.id}>
              <label className="flex items-center gap-3 px-3 py-2 cursor-pointer hover:bg-shade/60">
                <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} className="accent-[var(--accent)]" data-batch-pick={r.id} />
                <span className="min-w-0 truncate">{r.displayName}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          {pages > 1 && <>
            <Btn size="sm" flat disabled={cur === 0} onClick={() => setPage(cur - 1)}>{t('keepRel.prev')}</Btn>
            <span className="text-xs text-mute">{t('keepRel.page', { p: cur + 1, pages })}</span>
            <Btn size="sm" flat disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)}>{t('keepRel.next')}</Btn>
          </>}
          <span className="ml-auto text-xs text-mute" data-batch-picked="">{t('keepRel.picked', { n: picked.size })}</span>
          <Btn size="sm" flat onClick={onExit}>{t('keepRel.exit')}</Btn>
          <Btn size="sm" tone="accent" disabled={!picked.size} data-batch-start="" onClick={start}>{t('keepRel.batchStart', { n: picked.size })}</Btn>
        </div>
      </section>
    );
  }

  const items = batch.items();
  const running = items.some(i => busyStates.has(i.state));
  const failed = items.filter(i => i.state === 'failed').length;
  const ready = items.filter(i => i.state === 'ready');
  const preparing = items.some(i => i.state === 'queued' || i.state === 'preparing' || i.state === 'verifying');
  const confirming = items.some(i => i.state === 'confirming'); // 确认途中也能取消：还没轮到的集不再移走
  return (
    <section className="rounded-2xl bg-page border border-line shadow-card p-4 space-y-3 text-sm" data-keep-batch="run">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold text-ink mr-auto">{t('keepRel.batchTitle')}</h2>
        {(preparing || confirming) && <Btn size="sm" data-batch-cancel-all="" onClick={() => batch.cancelAll()}>{t('keepRel.cancelAll')}</Btn>}
        {failed > 0 && !running && <Btn size="sm" onClick={() => void batch.retryFailed()}>{t('keepRel.retryFailed', { n: failed })}</Btn>}
        <Btn size="sm" flat disabled={running} onClick={onExit}>{t('keepRel.exit')}</Btn>
      </div>
      {startedWith.current !== filterKey && <p className="text-xs text-mute" role="status">{t('keepRel.filterChanged')}</p>}
      <ul className="rounded-xl border border-line divide-y divide-line">{items.map(it => <ItemRow key={it.id} it={it} batch={batch} />)}</ul>
      {!preparing && !confirming && ready.length > 0 && (
        <div className="rounded-xl bg-shade/60 px-3.5 py-3 space-y-2" data-batch-confirm="">
          <p>{t('keepRel.passed', { n: ready.length, names: ready.map(i => i.title).join('、') })}</p>
          <p className="text-xs text-mute">{t('keepRel.trashNote')}</p>
          {ready.some(i => i.pf?.lostCards.length) && (
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={lostAck} onChange={e => setLostAck(e.target.checked)} className="accent-[var(--accent)]" data-batch-lostack="" />
              <span>{t('keepRel.lostCardsBatchAck')}</span>
            </label>
          )}
          <Btn size="sm" tone="accent" data-batch-go="" disabled={ready.some(i => i.pf?.lostCards.length) && !lostAck} onClick={() => void batch.confirm(ready.map(i => i.id))}>{t('keepRel.confirmBatch', { n: ready.length })}</Btn>
        </div>
      )}
    </section>
  );
};

export default KeepReleaseBatch;
