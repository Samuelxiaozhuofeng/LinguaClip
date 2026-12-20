import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnkiConfig, AIConfig, AnkiCardTemplateConfig } from '../types';
import * as Anki from '../utils/anki';
import * as AI from '../utils/ai';
import { AI_FEATURES, modelFor, normalizeBaseUrl, providerOf } from '../utils/aiConfig';
import { getTranscribeConfig } from '../utils/transcribeConfig';
import { IS_WINDOWS } from '../utils/platform';
import * as Storage from '../utils/storage';
import { useAnkiConnection } from '../hooks/useAnkiConnection';
import { useT } from '../utils/i18n';
import { Stamp } from './ui';
import { SettingsNav, SettingsSearchResults } from './SettingsNav';
import { searchSettings, type SettingsIndexItem, type SettingsPageId } from './settingsIndex';
import { SettingsGeneralPage, SettingsSpeakPage } from './SettingsPages';
import SettingsPractice from './SettingsPractice';
import SettingsLookup from './SettingsLookup';
import SettingsCards from './SettingsCards';
import SettingsTranscribe from './SettingsTranscribe';
import SettingsAI from './SettingsAI';
import { AiPrompt } from './SettingsAIImport';
import SettingsAnki from './SettingsAnki';
import SettingsData from './SettingsData';

type DeckByLang = NonNullable<AnkiCardTemplateConfig['deckByLang']>;

type AnkiPatch = {
  url?: string;
  deckName?: string;
  modelName?: string;
  fieldMapping?: Record<string, string>;
  deckByLang?: DeckByLang;
};

// Desktop Settings shell (docs/settings.md): left directory + single right page, bilingual search,
// cross-page jumps with fold expansion & brief highlight, and controlled AI/Anki state.
const Settings: React.FC<{ initialPage?: SettingsPageId; initialFolds?: string[] }> = ({ initialPage, initialFolds }) => {
  const t = useT();
  const [deckName, setDeckName] = useState('');
  const [modelName, setModelName] = useState('');
  const [fieldMapping, setFieldMapping] = useState<Record<string, string>>({});
  const [deckByLang, setDeckByLang] = useState<DeckByLang>({});

  const [aiCfg, setAiCfg] = useState<AIConfig>(() => AI.getAIConfig());
  const [cachedModels, setCachedModels] = useState<string[]>(() => AI.getCachedModels());
  const [sectionLength, setSectionLength] = useState(Storage.DEFAULT_SECTION_LENGTH);
  const [clipsVer, setClipsVer] = useState(0);

  const [activePage, setActivePage] = useState<SettingsPageId>(initialPage ?? 'general');
  const [openFolds, setOpenFolds] = useState<Record<string, boolean>>(() =>
    Object.fromEntries((initialFolds ?? []).map(id => [id, true])),
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const flashTimer = useRef<number>(0);
  const hlTimer = useRef<number>(0);
  const ankiConnection = useAnkiConnection();

  const flashSaved = () => {
    setSavedFlash(true);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setSavedFlash(false), 1500);
  };

  useEffect(() => () => {
    window.clearTimeout(flashTimer.current);
    window.clearTimeout(hlTimer.current);
  }, []);

  useEffect(() => {
    const savedAnki = Anki.getAnkiConfig();
    if (savedAnki) {
      ankiConnection.setUrl(savedAnki.url);
      if (savedAnki.card) {
        setDeckName(savedAnki.card.deckName);
        setModelName(savedAnki.card.modelName);
        setFieldMapping(savedAnki.card.fieldMapping || {});
        setDeckByLang(savedAnki.card.deckByLang || {});
      }
      ankiConnection.connect(savedAnki.url);
    }
    setSectionLength(Storage.getPracticeConfig().sectionLength);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setFoldOpen = (id: string, open: boolean) => setOpenFolds(prev => ({ ...prev, [id]: open }));

  const clearSearch = () => {
    setSearchQuery('');
    if (searchInputRef.current) searchInputRef.current.value = '';
  };

  const selectPage = (page: SettingsPageId) => {
    clearSearch();
    setActivePage(page);
  };

  const jumpTo = (page: SettingsPageId, opts: { foldIds?: string[]; anchorId?: string; highlight?: string } = {}) => {
    clearSearch();
    setActivePage(page);
    if (opts.foldIds?.length) {
      setOpenFolds(prev => {
        const next = { ...prev };
        for (const id of opts.foldIds!) next[id] = true;
        return next;
      });
    }
    if (opts.highlight) {
      setHighlightId(opts.highlight);
      window.clearTimeout(hlTimer.current);
      hlTimer.current = window.setTimeout(() => setHighlightId(null), 2000);
    }
    if (opts.anchorId) {
      const targetId = opts.anchorId;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }));
    }
  };

  const pickSearchResult = (item: SettingsIndexItem) => {
    jumpTo(item.page, { foldIds: item.foldIds, anchorId: item.anchorId, highlight: item.id });
  };

  const buildAnkiConfig = (patch: AnkiPatch = {}): AnkiConfig => {
    const url = patch.url ?? ankiConnection.url;
    const d = patch.deckName ?? deckName;
    const m = patch.modelName ?? modelName;
    const map = patch.fieldMapping ?? fieldMapping;
    const byLang = patch.deckByLang ?? deckByLang;
    return { url, card: d && m ? { deckName: d, modelName: m, fieldMapping: map, deckByLang: byLang } : null };
  };

  const saveAnki = (patch: AnkiPatch = {}) => {
    Anki.saveAnkiConfig(buildAnkiConfig(patch));
    flashSaved();
  };

  // Throws on failure; SettingsAnki shows the message next to the button.
  const createLinguaClip = async () => {
    const card = await Anki.setupLinguaClipCard(ankiConnection.url);
    setDeckName(card.deckName);
    setModelName(card.modelName);
    setFieldMapping(card.fieldMapping);
    saveAnki(card);
    ankiConnection.connect();
    return card;
  };

  // Preserve any fields written by mobile (profiles, provider, featureModels, tiers, dailyTokenCap, etc.).
  const saveAI = (next: AIConfig) => {
    const merged: AIConfig = { ...AI.getAIConfig(), ...next };
    setAiCfg(merged);
    AI.saveAIConfig(merged);
    flashSaved();
  };

  const patchAI = (patch: Partial<AIConfig>) => {
    const merged: AIConfig = { ...AI.getAIConfig(), ...patch };
    setAiCfg(merged);
    AI.saveAIConfig(merged);
    flashSaved();
  };

  const aiApiKey = aiCfg.apiKey ?? '';
  const badAiKey = !!aiApiKey && AI.isBadKey(aiApiKey);
  const aiReady = !!(
    aiApiKey &&
    !badAiKey &&
    normalizeBaseUrl(aiCfg.baseUrl) &&
    AI_FEATURES.some((f) => !!modelFor(f, aiCfg))
  );
  const lookupAiReady = AI.aiReady();

  const goAI = () => jumpTo('ai', { anchorId: 'settings-ai-connect' });

  const searching = searchQuery.trim().length > 0;
  const searchResults = useMemo(() => (searching ? searchSettings(searchQuery, {
    windows: IS_WINDOWS,
    localTranscribe: getTranscribeConfig().mode === 'local',
    customAi: providerOf(aiCfg) === 'custom',
    aiReady,
    pictureWords: Storage.getPictureWords(),
    exprWrite: Storage.getExprWrite(),
  }) : []), [searching, searchQuery, aiCfg, aiReady]);

  const ankiSummary =
    ankiConnection.status === 'success'
      ? (deckName ? `${t('settings.fold.ankiConnected')} · ${deckName}` : t('settings.fold.ankiConnected'))
      : ankiConnection.status === 'loading'
        ? t('settings.fold.ankiLoading')
        : ankiConnection.status === 'error'
          ? t('settings.fold.ankiError')
          : t('settings.fold.ankiIdle');

  return (
    <div className="max-w-[940px] mx-auto flex flex-col md:flex-row gap-5 md:gap-8 items-start">
      <SettingsNav
        activePage={activePage}
        searching={searching}
        aiReady={aiReady}
        searchInputRef={searchInputRef}
        onSelectPage={selectPage}
        onQueryChange={setSearchQuery}
        onClearSearch={clearSearch}
      />

      <div className="flex-1 min-w-0 w-full">
        {searching ? (
          <SettingsSearchResults query={searchQuery} results={searchResults} onPick={pickSearchResult} />
        ) : activePage === 'general' ? (
          <SettingsGeneralPage onSaved={flashSaved} highlightId={highlightId} />
        ) : activePage === 'practice' ? (
          <SettingsPractice
            sectionLength={sectionLength}
            setSectionLength={(v) => {
              setSectionLength(v);
              Storage.savePracticeConfig({ ...Storage.getPracticeConfig(), sectionLength: v });
              flashSaved();
            }}
            onSaved={flashSaved}
            detailOpen={!!openFolds['practice-detail']}
            onDetailOpenChange={v => setFoldOpen('practice-detail', v)}
            highlightId={highlightId}
          />
        ) : activePage === 'speak' ? (
          <SettingsSpeakPage onSaved={flashSaved} highlightId={highlightId} />
        ) : activePage === 'lookup' ? (
          <SettingsLookup
            onSaved={flashSaved}
            aiReady={lookupAiReady}
            goAI={goAI}
            advOpen={!!openFolds['lookup-adv']}
            onAdvOpenChange={v => setFoldOpen('lookup-adv', v)}
            jaOpen={!!openFolds['lookup-ja']}
            onJaOpenChange={v => setFoldOpen('lookup-ja', v)}
            highlightId={highlightId}
          >
            <AiPrompt
              aiReady={lookupAiReady}
              goAI={goAI}
              prompt={aiCfg.promptTemplate ?? AI.DEFAULT_PROMPT}
              setPrompt={(v) => patchAI({ promptTemplate: v })}
              open={!!openFolds['lookup-prompt']}
              onOpenChange={v => setFoldOpen('lookup-prompt', v)}
            />
          </SettingsLookup>
        ) : activePage === 'cards' ? (
          <SettingsCards
            onSaved={flashSaved}
            clipsVer={clipsVer}
            audioOpen={!!openFolds['cards-audio']}
            onAudioOpenChange={v => setFoldOpen('cards-audio', v)}
            highlightId={highlightId}
          />
        ) : activePage === 'ai' ? (
          <SettingsAI
            config={aiCfg}
            onPatch={patchAI}
            onReplace={saveAI}
            cachedModels={cachedModels}
            onModelsFetched={setCachedModels}
            advancedOpen={!!openFolds['ai-adv']}
            onAdvancedOpenChange={v => setFoldOpen('ai-adv', v)}
            importOpen={!!openFolds['ai-import']}
            onImportOpenChange={v => setFoldOpen('ai-import', v)}
            pictureOpen={!!openFolds['ai-picture']}
            onPictureOpenChange={v => setFoldOpen('ai-picture', v)}
            onSaved={flashSaved}
            highlightId={highlightId}
          />
        ) : activePage === 'import' ? (
          <SettingsTranscribe
            onSaved={flashSaved}
            compOpen={!!openFolds['import-comp']}
            onCompOpenChange={v => setFoldOpen('import-comp', v)}
            highlightId={highlightId}
          />
        ) : (
          <SettingsData
            onSaved={flashSaved}
            onClipsChanged={() => setClipsVer(v => v + 1)}
            ankiSummary={ankiSummary}
            syncOpen={!!openFolds['data-sync']}
            onSyncOpenChange={v => setFoldOpen('data-sync', v)}
            ankiOpen={!!openFolds['data-anki']}
            onAnkiOpenChange={v => setFoldOpen('data-anki', v)}
            keysOpen={!!openFolds['data-keys']}
            onKeysOpenChange={v => setFoldOpen('data-keys', v)}
            keptOpen={!!openFolds['data-kept']}
            onKeptOpenChange={v => setFoldOpen('data-kept', v)}
            highlightId={highlightId}
            anki={
              <SettingsAnki
                url={ankiConnection.url}
                setUrl={(v) => {
                  ankiConnection.setUrl(v);
                  saveAnki({ url: v });
                }}
                status={ankiConnection.status}
                error={ankiConnection.error}
                onConnect={() => ankiConnection.connect()}
                decks={ankiConnection.decks}
                models={ankiConnection.models}
                deckName={deckName}
                setDeckName={(v) => {
                  setDeckName(v);
                  saveAnki({ deckName: v });
                }}
                modelName={modelName}
                setModelName={(v) => {
                  setModelName(v);
                  saveAnki({ modelName: v });
                }}
                fieldMapping={fieldMapping}
                setFieldMapping={setFieldMapping}
                fetchModelFields={ankiConnection.fetchModelFields}
                saveAnki={saveAnki}
                createLinguaClip={createLinguaClip}
                deckByLang={deckByLang}
                setDeckByLang={(v) => {
                  setDeckByLang(v);
                  saveAnki({ deckByLang: v });
                }}
                refreshDecks={() => ankiConnection.connect()}
              />
            }
          />
        )}
      </div>

      {savedFlash && (
        <div className="fixed bottom-6 right-6 z-50">
          <Stamp tone="accent-soft" className="shadow-card">{t('settings.savedFlash')}</Stamp>
        </div>
      )}
    </div>
  );
};

export default Settings;
