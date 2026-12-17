// 设置 → AI → 折叠「模型分档、用量与高级」里的思考档位：日常 / 导师 / 批量整理各一个下拉（docs/ai-providers.md「思考档位」）。
import React from 'react';
import { getAIConfig, type AiTier } from '../utils/aiConfig';
import { THINKING_LEVELS, isThinkingLevel, withThinkingLevel, type ThinkingLevel } from '../utils/aiThinking';
import { useT } from '../utils/i18n';
import type { AIConfig } from '../types';
import { inputCls } from './ui';
import { highlightCls } from './SettingsRows';

const TIERS: AiTier[] = ['fast', 'tutor', 'batch'];

export const AiThinkingLevels: React.FC<{
  config: AIConfig;
  onPatch: (patch: Partial<AIConfig>) => void;
  highlighted?: boolean;
}> = ({ config, onPatch, highlighted = false }) => {
  const t = useT();
  const levelOf = (tier: AiTier): ThinkingLevel => {
    const v = config.thinking?.[tier];
    return isThinkingLevel(v) ? v : 'low';
  };
  const setLevel = (tier: AiTier, v: ThinkingLevel) =>
    onPatch({ thinking: withThinkingLevel(getAIConfig().thinking, tier, v) });

  return (
    <div id="s-ai-thinking" className={`py-4 border-y border-line scroll-mt-10 ${highlightCls(highlighted)}`}>
      <span className="block text-sm font-medium">{t('settingsAI.thinking')}</span>
      <span className="block text-xs text-mute mt-1 leading-relaxed">{t('settingsAI.thinkingHint')}</span>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
        {TIERS.map((tier) => (
          <label key={tier} className="block">
            <span className="block text-xs text-mute mb-1">{t(`settingsAI.thinkingTier_${tier}`)}</span>
            <select
              aria-label={`${t(`settingsAI.thinkingTier_${tier}`)} · ${t('settingsAI.thinking')}`}
              value={levelOf(tier)}
              onChange={(e) => setLevel(tier, e.target.value as ThinkingLevel)}
              className={inputCls}
            >
              {THINKING_LEVELS.map((lv) => <option key={lv} value={lv}>{t(`settingsAI.thinking_${lv}`)}</option>)}
            </select>
          </label>
        ))}
      </div>
      <span className="block mt-2 text-xs text-mute leading-relaxed">{t('settingsAI.thinkingNote')}</span>
    </div>
  );
};
