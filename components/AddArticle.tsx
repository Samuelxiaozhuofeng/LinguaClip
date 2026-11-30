// 添加文章 / 网页剪藏弹窗（粘贴正文或抓取公网网页正文，自动切句入库）。
import React, { useEffect, useMemo, useState } from 'react';
import { Globe, Loader2 } from 'lucide-react';
import type { VideoRecord } from '../types';
import { splitArticleLines } from '../utils/articleSplit';
import { DECK_LANGS, langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { useLang, useT } from '../utils/i18n';
import { createArticleRecord, fetchAndExtractArticle } from '../utils/importArticle';
import { Btn, Card, Field, Seg, inputCls } from './ui';

type Tab = 'paste' | 'url';

interface AddArticleProps {
  onClose: () => void;
  onCreated: (record: VideoRecord) => void | Promise<void>;
}

const AddArticle: React.FC<AddArticleProps> = ({ onClose, onCreated }) => {
  const t = useT();
  const uiLang = useLang();
  const [tab, setTab] = useState<Tab>('paste');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [lang, setLang] = useState<string>('');
  const [url, setUrl] = useState('');
  const [sourceUrl, setSourceUrl] = useState<string | undefined>(undefined);
  const [upgradedNote, setUpgradedNote] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lineCount = useMemo(() => splitArticleLines(text).length, [text]);
  const canSave = lineCount > 0 && !saving && !fetching;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const handleFetch = async () => {
    if (!url.trim() || fetching) return;
    setFetching(true);
    setError(null);
    setUpgradedNote(false);
    try {
      const clipped = await fetchAndExtractArticle(url);
      if (clipped.title && !title.trim()) setTitle(clipped.title);
      setText(clipped.text);
      setSourceUrl(clipped.url);
      setUpgradedNote(clipped.upgradedFromHttp);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('article:url_')) {
        setError(t('article.urlInvalid'));
      } else if (msg === 'article:no_content') {
        setError(t('article.noContent'));
      } else {
        setError(t('article.fetchFailHint', { detail: msg }));
      }
    } finally {
      setFetching(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const record = await createArticleRecord({
        title,
        text,
        sourceUrl,
        lang: (lang || undefined) as DictLang | undefined,
      });
      await onCreated(record);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg === 'article:empty' ? t('article.emptyHint') : msg);
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center p-4 fade-in" onClick={() => { if (!saving) onClose(); }}>
      <Card
        className="w-full max-w-xl max-h-[calc(100vh-2rem)] flex flex-col shadow-lift"
        role="dialog"
        aria-modal="true"
        aria-label={t('article.title')}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-6 pt-6 pb-3 flex items-center justify-between gap-3 shrink-0">
          <h3 className="text-xl font-semibold leading-tight">{t('article.title')}</h3>
          <Seg<Tab>
            size="sm"
            value={tab}
            onChange={v => { setTab(v); setError(null); }}
            options={[
              { value: 'paste', label: t('article.tabPaste') },
              { value: 'url', label: t('article.tabUrl') },
            ]}
          />
        </div>

        <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col">
          <div className="px-6 py-3 flex flex-col gap-4 overflow-y-auto min-h-0">
            {tab === 'url' && (
              <Field label={t('article.urlLabel')} hint={upgradedNote ? t('article.upgradedHttps') : undefined}>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={url}
                    onChange={e => { setUrl(e.target.value); setError(null); }}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleFetch().catch(console.error);
                      }
                    }}
                    placeholder={t('article.urlPlaceholder')}
                    className={inputCls}
                    autoFocus
                  />
                  <Btn type="button" tone="white" disabled={!url.trim() || fetching} onClick={() => { handleFetch().catch(console.error); }}>
                    {fetching ? <Loader2 size={14} className="animate-spin" /> : <Globe size={14} />}
                    {t(fetching ? 'article.fetching' : 'article.fetch')}
                  </Btn>
                </div>
              </Field>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-3">
              <Field label={t('article.nameLabel')}>
                <input
                  type="text"
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder={t('article.namePlaceholder')}
                  className={inputCls}
                  autoFocus={tab === 'paste'}
                />
              </Field>
              <Field label={t('article.langLabel')}>
                <select value={lang} onChange={e => setLang(e.target.value)} className={inputCls}>
                  <option value="">{t('article.langAuto')}</option>
                  {DECK_LANGS.filter(l => l !== 'other').map(l => (
                    <option key={l} value={l}>{langName(l, uiLang, '')}</option>
                  ))}
                </select>
              </Field>
            </div>

            <Field
              label={t('article.bodyLabel')}
              right={lineCount > 0 ? t('article.lineCount', { n: lineCount }) : undefined}
            >
              <textarea
                rows={9}
                value={text}
                onChange={e => { setText(e.target.value); setError(null); }}
                placeholder={t('article.bodyPlaceholder')}
                className="flat w-full px-3 py-2.5 text-sm text-ink placeholder:text-mute focus:border-accent leading-relaxed resize-y min-h-[160px]"
              />
            </Field>

            {error && (
              <div className="px-3.5 py-2.5 rounded-[10px] bg-shade text-xs text-ink flex items-center justify-between gap-3">
                <span className="leading-relaxed">{error}</span>
                {tab === 'url' && (
                  <Btn type="button" size="sm" onClick={() => { setTab('paste'); setError(null); }}>
                    {t('article.switchToPaste')}
                  </Btn>
                )}
              </div>
            )}
          </div>

          <div className="px-6 pt-3 pb-6 flex items-center justify-between gap-3 shrink-0 border-t border-line">
            <span className="text-xs text-mute">
              {lineCount > 0 ? t('article.lineCount', { n: lineCount }) : t('article.emptyHint')}
            </span>
            <div className="flex gap-2.5">
              <Btn type="button" disabled={saving} onClick={onClose}>{t('dialog.cancel')}</Btn>
              <Btn type="submit" tone="accent" disabled={!canSave}>
                {saving && <Loader2 size={14} className="animate-spin" />}
                {t(saving ? 'article.saving' : 'article.submit')}
              </Btn>
            </div>
          </div>
        </form>
      </Card>
    </div>
  );
};

export default AddArticle;
