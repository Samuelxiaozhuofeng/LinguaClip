// 「我也想这样说」/「加入我的表达」按钮（docs/sentence-mining.md「三层」）：只有用户点它，表达才进「我的表达」。
// 写入 fire-and-forget，不挡练习；成功后给「撤销」（只撤本次新增），失败给一句可重试的提示。已在列表且这一处也收过 = 只显示已加入。
// 状态（进行中 / 已加入 / 撤销）认「表达 + 这一处」：浮卡不关直接点到另一个词组，旧的撤销绝不带过去。
import React, { useState, useSyncExternalStore } from 'react';
import { Check, Plus } from 'lucide-react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { exprState, saveExpr, subscribeExpr, undoSaveExpr } from '../utils/speakDrill/exprStore';
import { findExpr, keepId, type AddUndo, type ExprInput } from '../utils/speakDrill/exprEdit';
import { sourceKey } from '../utils/speakDrill/exprModel';
import type { AttemptReport } from '../utils/speakDrill/exprSchedule';

type Props = {
  input: ExprInput;
  report?: () => AttemptReport | undefined; // the attempt just finished, saved in the same transaction
  label: 'keep' | 'add' | 'want'; // 我也想这样说 (cards) / 加入我的表达 (the check screen) / 我想表达 (the reader, docs/expr-write.md)
  pill?: boolean; // the phrase card's small round button
  onSave?: () => void; // clicked: the host notes what the user was reading (the reader's text exposure)
  onAdded?: (id: string) => void; // saved (or already there): e.g. prepare its writing scene in the background
};

type Phase = 'idle' | 'busy' | 'done' | 'fail';

export const ExprKeepBtn: React.FC<Props> = ({ input, report, label, pill, onSave, onAdded }) => {
  const t = useT();
  const st = useSyncExternalStore(subscribeExpr, exprState);
  const id = keepId(input);
  const [mine, setMine] = useState<{ id: string; phase: Phase; undo: AddUndo | null }>({ id, phase: 'idle', undo: null });
  const { phase, undo } = mine.id === id ? mine : { phase: 'idle' as Phase, undo: null };
  const put = (phase: Phase, undo: AddUndo | null) => setMine({ id, phase, undo }); // a late answer for another place shows nowhere
  const have = findExpr(st.exprs, input);
  const here = !!have && !have.out && (!input.source || have.sources.some(s => sourceKey(s) === sourceKey(input.source!)));

  const save = () => {
    if (phase === 'busy') return;
    onSave?.();
    put('busy', null);
    saveExpr(input, report?.()).then(r => { put('done', r?.undo ?? null); if (r?.id) onAdded?.(r.id); }, e => { console.error(e); put('fail', null); });
  };
  const takeBack = () => {
    if (!undo) return;
    put('busy', undo);
    undoSaveExpr(undo).then(() => put('idle', null), e => { console.error(e); put('fail', null); });
  };

  const cls = pill
    ? 'h-[30px] px-2.5 rounded-full border border-line bg-paper text-ink text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-shade disabled:opacity-60'
    : '';
  if (phase === 'done' || (here && phase !== 'fail')) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-accent-ink" role="status">
        <Check size={13} /> {t(label === 'want' ? 'ew.kept' : 'expr.kept')}
        {phase === 'done' && undo && <button type="button" onClick={takeBack} className="ml-1 text-mute hover:text-ink underline underline-offset-2">{t('expr.undo')}</button>}
      </span>
    );
  }
  const text = phase === 'fail' ? t('expr.saveFail') : t(label === 'keep' ? 'expr.keep' : label === 'want' ? 'ew.want' : 'expr.add');
  return pill
    ? <button type="button" className={cls} disabled={phase === 'busy'} onClick={e => { if (e.detail) e.currentTarget.blur(); save(); }}><Plus size={13} /> {text}</button>
    : <Btn size="sm" tone="white" disabled={phase === 'busy'} onClick={save}><Plus size={13} /> {text}</Btn>;
};

export default ExprKeepBtn;
