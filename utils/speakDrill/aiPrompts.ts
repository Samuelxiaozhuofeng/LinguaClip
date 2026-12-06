// 开口练 AI 提示词（场景扩词、AI 编句、AI 点评）：提示句与点评说明跟界面语言（中文界面简体中文、英文界面英文）。
import type { Lang } from '../i18n';

const isEn = (ui: Lang): boolean => ui === 'en';

/** 场景扩词：target = 目标语检索词；zh 字段 = 界面语言的译文检索词（英文界面的译文缓存是英文）。 */
export function expandScenePrompt(query: string, lang: string, ui: Lang): string {
  if (isEn(ui)) {
    return `The user wants real conversation lines for the scene "${query}" in a speaking drill (target language code: ${lang}).
List the words and phrases most common in everyday speech for this scene, to search a subtitle library.
Requirements:
- target: 12–18 common spoken words or 2–3 word phrases in the target language (${lang}) (base / usual forms, no full sentences).
- zh: 6–10 short matching English keywords (1–3 words each, used to search English subtitle translations).
Output JSON only: {"target":["..."],"zh":["..."]}, nothing else.`;
  }
  return `用户想在口语练习里找「${query}」这个场景的真实对话句子（目标语言代码：${lang}）。
请给出这个场景在日常口语里最常出现的词和短语，用来在字幕库里检索。
要求：
- target：12–18 个目标语言（${lang}）的常见口语词或 2–3 词短语（用原形/常用说法，不要整句）。
- zh：6–10 个对应的简短中文关键词（2–4 字，用于匹配中文字幕译文）。
只输出 JSON：{"target":["..."],"zh":["..."]}，不要其他文字。`;
}

/** AI 编句：每句 text = 目标语口语短句，zh = 界面语言的提示句。 */
export function generateScenePrompt(group: string, lang: string, ui: Lang): string {
  if (isEn(ui)) {
    return `Around the everyday scene "${group}", write 6 to 8 short, natural spoken practice lines in the target language (language code: ${lang}) that a learner can say out loud.
Requirements:
1. Each line is only 1 to 2 short sentences of idiomatic speech (use natural contractions such as I'm / don't / gonna in English), no formal writing or long passages.
2. Give each line a natural, accurate English hint (zh) that matches the speaker's real tone. The hint must be in English.
3. Cover different common expressions for this scene; don't repeat sentence patterns.
Output JSON only: {"items":[{"text":"...","zh":"..."}]}, nothing else.`;
  }
  return `请围绕「${group}」这个日常场景，用目标语言（语言代码：${lang}）编写 6 到 8 句最自然、可直接开口说的短口语练习句。
要求：
1. 每句只有 1 到 2 个短句，地道口语（英文自然使用缩略如 I'm / don't / gonna 等），不要书面语或长段落。
2. 每句给出自然准确的简体中文提示（zh），贴合说话人的真实语气。
3. 覆盖这个场景里不同的高频表达，不要重复句式。
只输出 JSON：{"items":[{"text":"...","zh":"..."}]}，不要输出其他文字。`;
}

/** AI 点评：verdict + 界面语言的一句说明 + 1 个地道说法及其界面语言的意思。 */
export function commentPrompt(lang: string, hint: string | null, text: string, said: string, ui: Lang): string {
  if (isEn(ui)) {
    return `The user is doing a spoken recall drill in a foreign language (target language: ${lang}).
Meaning (hint): ${hint ?? '(none)'}
Reference line: ${text}
The user just said: ${said || '(inaudible)'}

Give a short, plain-English comment on the user's wording (no grammar jargon), and 1 phrase that is the most natural thing to say in this context and can be reused right away.
Output JSON only:
{
  "verdict": "natural" | "stiff" | "off",
  "note": "one sentence in English on whether it sounds natural, what sounds translated, or what was left out (max 25 words)",
  "phrase": "1 natural target-language phrase or short expression (not a whole passage)",
  "phraseZh": "a short English meaning of that phrase (max 8 words)"
}
Verdict guide: natural = idiomatic, fine to say as is; stiff = meaning is right but stiff or literal; off = meaning drifted or key information is missing.
Nothing outside the JSON.`;
  }
  return `用户在做外语口语复述练习（目标语言：${lang}）。
中文意思：${hint ?? '（无）'}
参考原句：${text}
用户刚才说：${said || '（没听清）'}

请用简短大白话简体中文点评用户的表达（不讲语法术语），并给 1 个这个语境下最地道、可立刻套用的短语。
只输出 JSON：
{
  "verdict": "natural" | "stiff" | "off",
  "note": "一句话点出表达是否地道、哪里像翻译腔或漏了什么（45字以内）",
  "phrase": "1个地道目标语短语或短表达（不要整段）",
  "phraseZh": "这个短语的简短中文意思（15字以内）"
}
判档标准：natural = 自然地道可直接说；stiff = 意思对但偏生硬/中式；off = 意思偏了或关键信息漏了。
JSON 以外不要输出任何文字。`;
}

/** 图片词例句补提示：每行「序号<TAB>例句」，只回 {"hints":[...]}，按序号一一对应，界面语言。 */
export function pictureHintsPrompt(sentences: string[], ui: Lang): string {
  const rows = sentences.map((t, i) => `${i}\t${t}`).join('\n');
  if (isEn(ui)) {
    return `Translate each sentence below into natural, accurate English (a hint a learner will look at and then say the original line). Each row is "number<TAB>sentence".
Output JSON only: {"hints":["...", "..."]}, one hint per row in the same order, nothing else.

${rows}`;
  }
  return `把下面每句翻成自然准确的简体中文（给学习者看着提示再说出原句用）。每行格式为「序号<TAB>原句」。
只输出 JSON：{"hints":["…","…"]}，按序号一一对应、顺序不变，不要输出其他文字。

${rows}`;
}

/** 提示句长度上限：英文比中文长。 */
export const hintMaxLen = (ui: Lang): number => (isEn(ui) ? 240 : 160);
