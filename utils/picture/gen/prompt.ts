// 看图学词生图提示词构建（继承 kantu-words 规矩：扁平插画、8-14 物、不重不遮、无字无人无手）。
import type { GenLevel } from './types';

const LEVEL_RULES: Record<GenLevel, string> = {
  daily: '- Include 8 to 14 everyday objects that fit the scene, each one a distinct kind of thing a learner should be able to name.',
  advanced: [
    '- Include 8 to 14 specialised, technical, or less commonly named objects, parts, and fixtures that fit the scene, each one a distinct kind of thing.',
    '- The learner is advanced: leave out basic beginner objects (such as plain table, chair, cup, book, or sofa) and choose richer, more specific items.',
  ].join('\n'),
};

export function buildGenPrompt(topic: string, level: GenLevel = 'daily'): string {
  const cleanTopic = topic.trim() || 'everyday scene';
  return `Create a picture for a vocabulary-learning app: learners look at the picture and name the objects in it.
Scene / topic: ${cleanTopic}
Rules:
${LEVEL_RULES[level]}
- Each kind of object appears EXACTLY ONCE: no shelves, rows, or piles of the same thing.
- Every object must belong to this specific scene / topic; do not pad the picture with unrelated generic decor.
- Objects are clearly separated from each other, fully visible, not overlapping, not stacked or piled; no object is tiny.
- Absolutely NO text, letters, numbers, logos, posters with words, labels, or signs anywhere in the picture.
- No people, no hands, no faces.
- Eye-level view, even soft lighting, clean uncluttered background, clean flat illustration style.`;
}
