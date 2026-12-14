// 读字幕「文章」里的一个自然段：几句字幕（各自是 ReaderLine 行内 span）接成一段，段下方放这段打开的中文与简化版。
import React from 'react';
import { X } from 'lucide-react';
import type { Subtitle } from '../types';
import { useT } from '../utils/i18n';

export type LineTrans = { text: string | null; pending: boolean };
export type LineSimp = { text: string | null; pending: boolean; failed: boolean };

// Translations of the shown lines, one after another: CJK runs on, anything else gets a space.
export const joinTrans = (texts: string[]): string =>
  texts.reduce((acc, s) => (!acc ? s : /[　-ヿ一-鿿＀-￯]$/.test(acc) ? acc + s : `${acc} ${s}`), '');

const ReaderParagraph: React.FC<{
  lines: Subtitle[];
  textCls: string; // font size + line height
  ja: boolean;
  renderLine: (line: Subtitle) => React.ReactNode;
  transOf: (line: Subtitle) => LineTrans | null; // null: this line's translation isn't open
  simpOf: (line: Subtitle) => LineSimp | null; // null: this line's simplified version isn't open
  onSimplify?: (line: Subtitle) => void;
}> = ({ lines, textCls, ja, renderLine, transOf, simpOf, onSimplify }) => {
  const t = useT();
  const shown = lines.map(transOf).filter((x): x is LineTrans => x !== null);
  const texts = shown.map(x => x.text).filter((x): x is string => !!x);
  const waiting = shown.some(x => !x.text && x.pending);
  const failed = shown.some(x => !x.text && !x.pending);
  const simps = lines.map(l => [l, simpOf(l)] as const).filter((p): p is readonly [Subtitle, LineSimp] => p[1] !== null);
  return (
    <div data-paragraph className="mb-[1em]">
      <p className={`font-serif break-words text-ink ${textCls}`}>
        {lines.map((l, i) => (
          <React.Fragment key={l.id}>{i > 0 && !ja ? ' ' : null}{renderLine(l)}</React.Fragment>
        ))}
      </p>
      {shown.length > 0 && (
        <p data-para-trans className="mt-1.5 text-[15px] leading-relaxed text-mute">
          {joinTrans(texts)}
          {waiting ? <span className="text-xs">{texts.length ? ' … ' : ''}{t('reader.translating')}</span>
            : failed ? <span className="text-xs">{texts.length ? ' ' : ''}{t('reader.transFailedPara')}</span> : null}
        </p>
      )}
      {simps.map(([l, s]) => (
        <div key={l.id} data-simplified-line className="mt-2 px-3 py-2 rounded-lg bg-page border border-line flex items-start gap-2">
          <span className="shrink-0 mt-0.5 px-1.5 py-0.5 rounded bg-shade text-[11px] font-medium text-mute">{t('simplify.label')}</span>
          <div className="flex-1 min-w-0 text-[15px] leading-relaxed">
            {s.text ? <p className="font-serif text-ink/90 break-words">{s.text}</p>
              : s.pending ? <span className="text-xs text-mute">{t('simplify.loading')}</span>
              : s.failed && onSimplify ? <button type="button" onClick={() => onSimplify(l)} className="text-xs text-accent hover:underline">{t('simplify.failed')}</button>
              : null}
          </div>
          {onSimplify && (
            <button type="button" onClick={() => onSimplify(l)} title={t('simplify.hide')} aria-label={t('simplify.hide')}
              className="shrink-0 p-1 rounded text-mute hover:text-ink"><X size={14} /></button>
          )}
        </div>
      ))}
    </div>
  );
};

export default ReaderParagraph;
