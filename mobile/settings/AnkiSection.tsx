// Settings → AnkiDroid section (docs/android-roadmap.md M2.5): Android native only.
// Shows AnkiDroid installation / permission / initialization / ready status, actions,
// and auto-refreshes when returning to foreground (visibilitychange / focus).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { DictLang } from '../../utils/dictionary';
import { langName } from '../../utils/deckLang';
import { getLang, useT } from '../../utils/i18n';
import {
  clearVocabAnkiBaseline, getAllVocabAnkiSummaries, importAnkiDroidBaseline, type VocabAnkiSummary,
} from '../../utils/vocabAnki';
import { isAndroidNative } from '../platform/androidBridge';
import { ankiDecks, ankiOpen, ankiRequestPermission, ankiStatus, type AnkiDeck, type AnkiDroidStatus } from '../platform/ankiDroid';
import { classifyAnkiStatus } from '../review/cardFilter';
import { btnSmall, btnSoft, sheet } from '../ui';

const VOCAB_LANGS: DictLang[] = ['en', 'ja', 'es', 'fr', 'de', 'no'];

export const AnkiSection: React.FC = () => {
  const android = isAndroidNative();
  const t = useT();
  const [status, setStatus] = useState<AnkiDroidStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [vocabOpen, setVocabOpen] = useState(false);
  const [decks, setDecks] = useState<AnkiDeck[]>([]);
  const [vocabLang, setVocabLang] = useState<DictLang>('en');
  const [vocabDeck, setVocabDeck] = useState('');
  const [vocabFieldIdx, setVocabFieldIdx] = useState(0);
  const [vocabBusy, setVocabBusy] = useState(false);
  const [vocabMsg, setVocabMsg] = useState('');
  const [summaries, setSummaries] = useState<Partial<Record<DictLang, VocabAnkiSummary>>>({});
  const alive = useRef(true);

  const refreshSummaries = useCallback(() => {
    getAllVocabAnkiSummaries().then(s => { if (alive.current) setSummaries(s); }).catch(() => {});
  }, []);

  const refresh = useCallback(() => {
    if (!android) return;
    ankiStatus()
      .then(s => { if (alive.current) { setStatus(s); setNote(''); } })
      .catch(() => { if (alive.current) setStatus({ installed: false, permitted: false, apiAvailable: false }); });
  }, [android]);

  useEffect(() => {
    alive.current = true;
    if (!android) return () => { alive.current = false; };
    refresh();
    const onVis = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', refresh);
    return () => {
      alive.current = false;
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', refresh);
    };
  }, [android, refresh]);

  if (!android) return null;

  const state = classifyAnkiStatus(status);

  const openAnki = async () => {
    setBusy(true);
    setNote('');
    try {
      await ankiOpen();
    } catch (e) {
      console.error(e);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const requestPerm = async () => {
    setBusy(true);
    setNote('');
    try {
      const res = await ankiRequestPermission();
      if (!res?.granted && alive.current) setNote(t(res?.settings ? 'm.ankiPermSettings' : 'm.ankiPermDenied'));
      refresh();
    } catch (e) {
      console.error(e);
      if (alive.current) setNote(t('m.ankiPermDenied'));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const statusText = (() => {
    if (state === 'loading') return t('m.ankiChecking');
    if (state === 'not_installed') return t('m.ankiNotInstalled');
    if (state === 'no_permission') return t('m.ankiNoPerm');
    if (state === 'not_initialized') return t('m.ankiNotInit');
    return status?.version ? t('m.ankiReadyVer', { v: status.version }) : t('m.ankiReady');
  })();

  const statusTone = state === 'ready' ? 'text-ink font-medium' : state === 'loading' ? 'text-mute' : 'text-accent';

  return (
    <section className="flex flex-col gap-2">
      <p className="text-[13px] text-mute">{t('m.ankiTitle')}</p>
      <div className={`${sheet} px-4 py-3.5 flex flex-col gap-2.5`}>
        <p className={`text-[14px] ${statusTone}`}>{statusText}</p>
        <p className="text-xs text-mute leading-relaxed">{t('m.ankiHint')}</p>
        {note && <p role="alert" className="text-xs text-accent">{note}</p>}
        <div className="flex flex-wrap gap-2 pt-0.5">
          {state === 'not_installed' && (
            <button type="button" disabled={busy} onClick={() => void openAnki()} className={btnSmall}>
              {t('m.ankiNeedInstall')}
            </button>
          )}
          {state === 'no_permission' && (
            <button type="button" disabled={busy} onClick={() => void requestPerm()} className={btnSmall}>
              {t('m.ankiGrant')}
            </button>
          )}
          {state === 'not_initialized' && (
            <button type="button" disabled={busy} onClick={() => void openAnki()} className={btnSmall}>
              {t('m.ankiNeedInit')}
            </button>
          )}
          {state === 'ready' && (
            <button type="button" disabled={busy} onClick={() => void openAnki()} className={btnSoft}>
              {t('m.ankiOpen')}
            </button>
          )}
          <button type="button" disabled={busy} onClick={refresh} className={btnSoft}>
            {t('m.ankiRefresh')}
          </button>
        </div>
        {state === 'ready' && (
          <div className="pt-2 border-t border-shade flex flex-col gap-2">
            <button
              type="button"
              onClick={() => {
                const next = !vocabOpen;
                setVocabOpen(next);
                if (next) {
                  refreshSummaries();
                  ankiDecks().then(r => { if (alive.current) setDecks(r?.decks ?? []); }).catch(() => {});
                }
              }}
              className="text-left text-[13px] text-ink font-medium py-1 flex items-center justify-between"
            >
              <span>{t('settingsAnki.vocabFold')}</span>
              <span className="text-mute">{vocabOpen ? '▾' : '▸'}</span>
            </button>
            {vocabOpen && (
              <div className="flex flex-col gap-2.5 pb-1">
                <p className="text-xs text-mute leading-relaxed">{t('settingsAnki.vocabHint')}</p>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={vocabLang}
                    onChange={e => setVocabLang(e.target.value as DictLang)}
                    aria-label={t('settingsAnki.vocabLang')}
                    className="h-10 rounded-lg border border-line bg-page px-2.5 text-sm"
                  >
                    {VOCAB_LANGS.map(l => <option key={l} value={l}>{langName(l, getLang(), '')}</option>)}
                  </select>
                  <select
                    value={vocabFieldIdx}
                    onChange={e => setVocabFieldIdx(Number(e.target.value) || 0)}
                    aria-label={t('settingsAnki.vocabField')}
                    className="h-10 rounded-lg border border-line bg-page px-2.5 text-sm"
                  >
                    <option value={0}>{t('settingsAnki.vocabFieldAuto')}</option>
                    {[1, 2, 3, 4, 5, 6, 7].map(i => (
                      <option key={i} value={i}>{t('settingsAnki.vocabFieldIdx', { n: i + 1 })}</option>
                    ))}
                  </select>
                </div>
                <select
                  value={vocabDeck}
                  onChange={e => setVocabDeck(e.target.value)}
                  aria-label={t('settingsAnki.vocabDeck')}
                  className="h-10 w-full rounded-lg border border-line bg-page px-2.5 text-sm"
                >
                  <option value="">{t('settingsAnki.selectDeck')}</option>
                  {decks.map(d => <option key={d.id} value={d.name}>{d.name}</option>)}
                </select>
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    disabled={!vocabDeck || vocabBusy}
                    onClick={async () => {
                      setVocabBusy(true); setVocabMsg('');
                      try {
                        const res = await importAnkiDroidBaseline([vocabDeck], vocabFieldIdx, vocabLang);
                        refreshSummaries();
                        if (alive.current) {
                          setVocabMsg(res.count === 0 ? t('settingsAnki.vocabEmpty') : res.truncated ? t('settingsAnki.vocabTruncated') : '');
                        }
                      } catch (e) {
                        if (alive.current) setVocabMsg(`${t('settingsAnki.vocabFailed')}${e instanceof Error ? e.message : String(e)}`);
                      } finally {
                        if (alive.current) setVocabBusy(false);
                      }
                    }}
                    className={btnSmall}
                  >
                    {vocabBusy ? t('settingsAnki.vocabImporting') : t('settingsAnki.vocabImport')}
                  </button>
                  {summaries[vocabLang] && (
                    <span className="text-xs text-mute flex items-center gap-2">
                      {t('settingsAnki.vocabImported', { n: summaries[vocabLang]!.count, deck: summaries[vocabLang]!.deckNames.join(', ') })}
                      <button
                        type="button"
                        onClick={() => { void clearVocabAnkiBaseline(vocabLang).then(refreshSummaries); }}
                        className="text-ink underline underline-offset-2"
                      >
                        {t('settingsAnki.vocabClear')}
                      </button>
                    </span>
                  )}
                </div>
                {vocabMsg && <p className="text-xs text-accent break-all">{vocabMsg}</p>}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
