// 字幕单句纠错弹窗与持久化分发（B1.3）：改字与改时间统一基于最新正文并经 reviewRemap.remapVideoCards 同步更新卡片。
import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Card } from './ui';
import { type DictKey, useT } from '../utils/i18n';
import { cancelPhraseJob } from '../utils/phrasePrep';
import { remapVideoCards } from '../utils/reviewRemap';
import { type LineEditError, parseSRT, serializeSRT, validateLineEdit } from '../utils/srtParser';
import { formatTimeCode } from '../utils/storage';
import { bumpTs } from '../utils/syncClock';
import { getSyncDeviceId } from '../utils/syncConfig';
import { getVideoRecord } from '../utils/videoStorage';

type SubtitleEditListener = (videoId: string, subtitleText: string, subsAt: number, subsBy: string) => void;
const editListeners = new Set<SubtitleEditListener>();

export const subscribeSubtitleEdit = (fn: SubtitleEditListener): (() => void) => {
  editListeners.add(fn);
  return () => { editListeners.delete(fn); };
};

const emitSubtitleEdit = (videoId: string, subtitleText: string, subsAt: number, subsBy: string) => {
  editListeners.forEach(fn => {
    try { fn(videoId, subtitleText, subsAt, subsBy); } catch { /* isolate */ }
  });
};

export type ApplyLineEditResult =
  | { ok: true; subtitleText: string; lines: Subtitle[]; subsAt: number; subsBy: string; remapped: boolean }
  | { ok: false; error: LineEditError | 'saveFail' };

const roundMs = (n: number): number => Math.round(n * 1000) / 1000;

export async function applySubtitleLineEdit(opts: {
  record: VideoRecord;
  lines: Subtitle[];
  index: number;
  nextText: string;
  nextStart: number;
  nextEnd: number;
  now?: number;
}): Promise<ApplyLineEditResult> {
  const { record, lines, index, nextText, nextStart, nextEnd, now = Date.now() } = opts;
  const initialCheck = validateLineEdit(lines, index, nextText, nextStart, nextEnd);
  if ('error' in initialCheck) return { ok: false, error: initialCheck.error };

  const origLine = lines[index];
  const newSubsBy = getSyncDeviceId();

  try {
    const existing = await getVideoRecord(record.id);
    if (!existing) return { ok: false, error: 'outOfRange' };

    // Always base the replacement on the latest persisted subtitleText so concurrent sync edits to other lines survive.
    const freshLines = parseSRT(existing.subtitleText);
    let targetIdx = index < freshLines.length && Math.abs(freshLines[index].startTime - origLine.startTime) < 0.01 ? index : -1;
    if (targetIdx < 0) targetIdx = freshLines.findIndex(l => Math.abs(l.startTime - origLine.startTime) < 0.01);
    if (targetIdx < 0) targetIdx = index >= 0 && index < freshLines.length ? index : -1;
    if (targetIdx < 0) return { ok: false, error: 'outOfRange' };

    const check = validateLineEdit(freshLines, targetIdx, nextText, nextStart, nextEnd);
    if ('error' in check) return { ok: false, error: check.error };

    const cur = freshLines[targetIdx];
    const timeChanged =
      Math.abs(check.startTime - roundMs(cur.startTime)) >= 0.0005 ||
      Math.abs(check.endTime - roundMs(cur.endTime)) >= 0.0005;

    const nextLines: Subtitle[] = freshLines.map((l, i) =>
      i === targetIdx ? { ...l, text: check.text, startTime: check.startTime, endTime: check.endTime } : l,
    );
    const newSubtitleText = serializeSRT(nextLines);
    const newSubsAt = bumpTs(Math.max(record.subsAt ?? 0, existing.subsAt ?? 0), now);

    // Both text-only and timestamp edits go through remapVideoCards so sentence/word cards stay in sync with card.text
    // (preserving schedule, saved, clip, ankiAt, mastered; zero tombstones when timestamps are unchanged).
    const remapId = `edit:${record.id}:${newSubsAt}:${targetIdx}`;
    const res = await remapVideoCards({
      videoId: record.id,
      remapId,
      newSubtitleText,
      newSubsAt,
      newSubsBy,
      pairs: [{ fromStart: cur.startTime, toStart: check.startTime, toEnd: check.endTime, toText: check.text }],
      lineEdit: { index: targetIdx, fromStart: cur.startTime, startTime: check.startTime, endTime: check.endTime, text: check.text },
    });

    const committedText = res.subtitleText || newSubtitleText;
    const committedSubsAt = res.subsAt || newSubsAt;
    const committedLines = committedText === newSubtitleText ? nextLines : parseSRT(committedText);
    cancelPhraseJob(record.id); // phrases being found for the old text: stop (docs/phrases.md)
    emitSubtitleEdit(record.id, committedText, committedSubsAt, newSubsBy);
    return { ok: true, subtitleText: committedText, lines: committedLines, subsAt: committedSubsAt, subsBy: newSubsBy, remapped: timeChanged };
  } catch (err) {
    console.error(err);
    return { ok: false, error: 'saveFail' };
  }
}

export const formatEditSec = (s: number): string => {
  const ms = Math.max(0, Math.round((Number.isFinite(s) ? s : 0) * 1000));
  return (ms / 1000).toFixed(ms % 10 === 0 ? 2 : 3);
};

const SubtitleEditModal: React.FC<{
  record: VideoRecord;
  lines: Subtitle[];
  index: number;
  onSaved: (res: Extract<ApplyLineEditResult, { ok: true }>) => void;
  onClose: () => void;
}> = ({ record, lines, index, onSaved, onClose }) => {
  const t = useT();
  const line = lines[index];
  const prev = index > 0 ? lines[index - 1] : null;
  const next = index + 1 < lines.length ? lines[index + 1] : null;

  const [text, setText] = useState(line?.text ?? '');
  const [startStr, setStartStr] = useState(() => (line ? formatEditSec(line.startTime) : '0.00'));
  const [endStr, setEndStr] = useState(() => (line ? formatEditSec(line.endTime) : '0.00'));
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  if (!line) return null;

  const parsedStart = Number(startStr);
  const parsedEnd = Number(endStr);
  const check = validateLineEdit(lines, index, text, parsedStart, parsedEnd);
  const timeChanged =
    check.ok &&
    (Math.abs(check.startTime - roundMs(line.startTime)) >= 0.0005 ||
      Math.abs(check.endTime - roundMs(line.endTime)) >= 0.0005);

  const nudge = (which: 'start' | 'end', delta: number) => {
    setSaveErr(null);
    const cur = which === 'start' ? Number(startStr) : Number(endStr);
    const base = Number.isFinite(cur) ? cur : (which === 'start' ? line.startTime : line.endTime);
    const nextVal = Math.max(0, roundMs(base + delta));
    if (which === 'start') setStartStr(formatEditSec(nextVal));
    else setEndStr(formatEditSec(nextVal));
  };

  const handleSave = async () => {
    if (!check.ok || saving) return;
    setSaving(true);
    setSaveErr(null);
    const res = await applySubtitleLineEdit({
      record,
      lines,
      index,
      nextText: text,
      nextStart: parsedStart,
      nextEnd: parsedEnd,
    });
    setSaving(false);
    if ('error' in res) {
      setSaveErr(t(`subEdit.err_${res.error}` as DictKey));
      return;
    }
    onSaved(res);
  };

  const errText = saveErr ?? ('error' in check ? t(`subEdit.err_${check.error}` as DictKey) : null);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 fade-in"
      onMouseDown={onClose}
      onKeyDown={e => e.stopPropagation()}
    >
      <Card
        className="w-full max-w-md p-5 flex flex-col gap-4 shadow-lift"
        role="dialog"
        aria-modal="true"
        aria-label={t('subEdit.title')}
        onMouseDown={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-ink">{t('subEdit.title')}</h3>
          <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')}>
            <X size={16} />
          </Btn>
        </div>

        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-mute">{t('subEdit.text')}</span>
          <textarea
            value={text}
            onChange={e => { setText(e.target.value); setSaveErr(null); }}
            rows={3}
            autoFocus
            className="w-full rounded-xl border border-line bg-shade px-3 py-2 text-sm text-ink leading-relaxed focus:outline-none focus:border-accent resize-y"
          />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-mute flex items-center justify-between">
              <span>{t('subEdit.start')}</span>
              <span className="tabular-nums">{Number.isFinite(parsedStart) ? formatTimeCode(parsedStart) : '--:--'}</span>
            </span>
            <div className="flex items-center gap-1">
              <Btn size="sm" onClick={() => nudge('start', -0.1)} className="!px-2">-0.1</Btn>
              <input
                type="number"
                step="0.001"
                min="0"
                value={startStr}
                onChange={e => { setStartStr(e.target.value); setSaveErr(null); }}
                className="w-full min-w-0 h-8 rounded-lg border border-line bg-shade px-2 text-sm tabular-nums text-ink focus:outline-none focus:border-accent"
              />
              <Btn size="sm" onClick={() => nudge('start', 0.1)} className="!px-2">+0.1</Btn>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-mute flex items-center justify-between">
              <span>{t('subEdit.end')}</span>
              <span className="tabular-nums">{Number.isFinite(parsedEnd) ? formatTimeCode(parsedEnd) : '--:--'}</span>
            </span>
            <div className="flex items-center gap-1">
              <Btn size="sm" onClick={() => nudge('end', -0.1)} className="!px-2">-0.1</Btn>
              <input
                type="number"
                step="0.001"
                min="0"
                value={endStr}
                onChange={e => { setEndStr(e.target.value); setSaveErr(null); }}
                className="w-full min-w-0 h-8 rounded-lg border border-line bg-shade px-2 text-sm tabular-nums text-ink focus:outline-none focus:border-accent"
              />
              <Btn size="sm" onClick={() => nudge('end', 0.1)} className="!px-2">+0.1</Btn>
            </div>
          </div>
        </div>

        {(prev || next) && (
          <p className="text-xs text-mute">
            {t('subEdit.bounds', {
              from: prev ? `${formatEditSec(prev.endTime)}s` : '0.00s',
              to: next ? `${formatEditSec(next.startTime)}s` : '∞',
            })}
          </p>
        )}

        {timeChanged && <p className="text-xs text-mute">{t('subEdit.remapHint')}</p>}
        {errText && <p role="alert" className="text-xs text-accent">{errText}</p>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Btn onClick={onClose} disabled={saving}>{t('dialog.cancel')}</Btn>
          <Btn tone="accent" onClick={() => { void handleSave(); }} disabled={!check.ok || saving}>
            {saving ? t('subEdit.saving') : t('subEdit.save')}
          </Btn>
        </div>
      </Card>
    </div>
  );
};

export default SubtitleEditModal;
