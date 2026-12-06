// 开口练内置场景词表（6 场景 × 多语种）与全库本地检索（lemmatize + 词组/子串 + 已缓存译文）。
// 支持语种：en / ja / es / fr / de / ko（及 zh 译文词）；docs/languages.md 中其余语种（如 no / it / pt）自动退回 en 词表 + zh 译文词匹配。
import type { VideoRecord } from '../../types';
import type { TransTo } from '../../pro/transPrep';
import { aiRouter } from '../aiConfig';
import type { DictLang } from '../dictionary';
import { getLang } from '../i18n';
import { findWord, readKeywords } from '../keywordPrep';
import { lemmatizeTokens } from '../lemmatize';
import { getAllCards } from '../review';
import type { ReviewCard } from '../reviewSchedule';
import { getAllVideoRecords, getVideoRecord } from '../videoStorage';
import { SCENE_CHIPS, type DrillItem } from './contract';
import {
  isEligibleLine,
  isEligibleRecord,
  loadEpisodeBundle,
  makeMaterialDrillItem,
  normalizeTextForDedup,
  resolveDrillLang,
  scoreLine,
  type EpisodeBundle,
  type PickerDeps,
} from './picker';
import { lineDrillKey } from './schedule';
import { readSpeakExcluded } from './store';

export type SceneChip = (typeof SCENE_CHIPS)[number];

interface SceneLexicon {
  zh: string[];
  en: string[];
  ja: string[];
  es: string[];
  fr: string[];
  de: string[];
  ko: string[];
}

export const SCENE_LEXICONS: Record<SceneChip, SceneLexicon> = {
  点餐: {
    zh: ['点餐', '菜单', '买单', '结账', '打包', '带走', '堂食', '推荐', '加冰', '少糖', '过敏', '忌口', '一杯', '来一份', '服务员', '账单', '咖啡', '好吃'],
    en: ['order', 'menu', 'check', 'bill', 'table', 'waiter', 'recommend', 'special', 'takeout', 'to go', 'dine in', 'allergic', 'spicy', 'ice', 'coffee', 'drink', 'side', 'refill', 'separate', 'split', 'have the', 'grab a bite'],
    ja: ['注文', 'メニュー', 'お会計', 'お勘定', '持ち帰り', 'テイクアウト', '店内', 'おすすめ', 'アレルギー', '辛い', '氷', 'コーヒー', '水', 'お代わり', '席', '予約', 'ください', 'にします', '別々'],
    es: ['pedir', 'menú', 'carta', 'cuenta', 'mesa', 'camarero', 'recomendar', 'llevar', 'picante', 'alergia', 'hielo', 'café', 'agua', 'plato', 'postre', 'propina', 'bebida', 'para mí'],
    fr: ['commander', 'menu', 'carte', 'addition', 'table', 'serveur', 'recommander', 'emporter', 'épicé', 'allergie', 'glaçon', 'café', 'eau', 'plat', 'dessert', 'boisson', 'je vais prendre'],
    de: ['bestellen', 'speisekarte', 'rechnung', 'zahlen', 'tisch', 'kellner', 'empfehlen', 'mitnehmen', 'scharf', 'allergie', 'eis', 'kaffee', 'wasser', 'gericht', 'getränk', 'ich nehme', 'getrennt'],
    ko: ['주문', '메뉴', '계산', '영수증', '포장', '매장', '추천', '알레르기', '매워', '얼음', '커피', '물', '리필', '자리', '예약', '주세요', '먹을래', '따로'],
  },
  求助: {
    zh: ['帮忙', '帮我', '帮一下', '麻烦', '请问', '迷路', '怎么走', '在哪', '找不着', '坏了', '打不开', '能不能', '可以帮', '拜托', '急用', '救命', '借一下'],
    en: ['help', 'favor', 'hand', 'assist', 'excuse me', 'could you', 'would you mind', 'lost', 'direction', 'find', 'broken', 'stuck', 'work', 'borrow', 'show me', 'figure out', 'need a', 'save me'],
    ja: ['手伝う', '助けて', 'お願い', 'すみません', '道', '迷う', 'どこ', '行き方', '壊れる', '開かない', '困る', '借りる', '教えて', 'もらえますか', 'いただけますか', '見つからない'],
    es: ['ayuda', 'ayudar', 'favor', 'perdón', 'disculpa', 'perdido', 'dirección', 'dónde', 'encontrar', 'roto', 'funciona', 'prestar', 'mostrar', 'podrías', 'puede', 'necesito'],
    fr: ['aide', 'aider', 'service', 'excusez', 'pardon', 'perdu', 'chemin', 'où', 'trouver', 'cassé', 'marche', 'prêter', 'montrer', 'pourriez', 'besoin', 'coup de main'],
    de: ['hilfe', 'helfen', 'gefallen', 'entschuldigung', 'verlaufen', 'weg', 'wo', 'finden', 'kaputt', 'funktioniert', 'leihen', 'zeigen', 'könnten', 'kannst du', 'brauche'],
    ko: ['도와', '도움', '부탁', '실례', '저기요', '길', '어디', '찾다', '고장', '안 돼', '빌려', '알려', '줄 수 있', '필요해', '곤란'],
  },
  寒暄: {
    zh: ['好久不见', '最近怎么样', '还好吗', '近况', '周末', '天气', '忙不忙', '过得', '认识你', '幸会', '保重', '回见', '下次见', '早安', '晚上好', '辛苦了'],
    en: ['how are you', 'long time', 'lately', 'up to', 'going', 'weekend', 'weather', 'busy', 'nice to meet', 'catch up', 'see you', 'take care', 'morning', 'how was', 'doing well', 'family', 'work going'],
    ja: ['久しぶり', '元気', '最近', '調子', '週末', '天気', '忙しい', 'はじめまして', 'よろしく', 'お疲れ', 'またね', '気をつけて', 'おはよう', 'こんばんは', 'どうだった', '仕事'],
    es: ['qué tal', 'cómo estás', 'cuánto tiempo', 'últimamente', 'fin de semana', 'tiempo', 'clima', 'ocupado', 'mucho gusto', 'encantado', 'cuídate', 'hasta luego', 'buenos días', 'qué haces'],
    fr: ['ça va', 'comment allez', 'longtemps', 'dernièrement', 'week-end', 'temps', 'occupé', 'enchanté', 'ravi', 'prends soin', 'à bientôt', 'bonjour', 'salut', 'quoi de neuf'],
    de: ['wie geht', 'lange nicht', 'letzter zeit', 'wochenende', 'wetter', 'beschäftigt', 'freut mich', 'pass auf', 'bis bald', 'guten morgen', 'hallo', 'was gibt', 'alles klar'],
    ko: ['오랜만', '잘 지냈', '요즘', '어때', '주말', '날씨', '바빠', '반가워', '수고', '조심해', '다음에', '안녕', '잘 지내', '별일'],
  },
  抱怨: {
    zh: ['受不了', '烦死', '太慢', '太贵', '等太久', '迟到', '糟糕', '坑人', '气死', '无语', '怎么又', '搞什么', '没用', '不公平', '吵死', '卡死', '太离谱', '失望'],
    en: ['annoying', 'frustrating', 'ridiculous', 'terrible', 'awful', 'worst', 'sick of', 'tired of', 'can\'t stand', 'wait', 'late', 'expensive', 'overpriced', 'broken', 'unfair', 'noisy', 'disappointed', 'waste', 'again', 'seriously'],
    ja: ['うざい', '最悪', 'ひどい', 'ありえない', '高い', '遅い', '待たせる', '疲れた', 'うんざり', 'イライラ', 'うるさい', '不便', 'がっかり', '無駄', 'またか', '勘弁', '不公平', '文句'],
    es: ['molesto', 'ridículo', 'terrible', 'horrible', 'peor', 'harto', 'cansado', 'esperar', 'tarde', 'caro', 'roto', 'injusto', 'ruido', 'decepcionado', 'otra vez', 'en serio', 'qué fastidio'],
    fr: ['énervant', 'ridicule', 'terrible', 'horrible', 'pire', 'marre', 'fatigué', 'attendre', 'retard', 'cher', 'cassé', 'injuste', 'bruit', 'déçu', 'encore', 'sérieusement', 'n\'importe quoi'],
    de: ['nervig', 'lächerlich', 'schrecklich', 'furchtbar', 'schlimm', 'satt', 'müde', 'warten', 'spät', 'teuer', 'kaputt', 'unfair', 'laut', 'enttäuscht', 'schon wieder', 'ernsthaft', 'verschwendung'],
    ko: ['짜증', '최악', '말도 안 돼', '비싸', '느려', '기다리', '늦었', '지쳤', '시끄러', '불공평', '실망', '또야', '진짜', '답답', '화나', '별로'],
  },
  请假: {
    zh: ['请假', '休假', '病假', '年假', '不舒服', '发烧', '感冒', '看医生', '家里有事', '改期', '推迟', '取消', '今天去不了', '调休', '居家办公', '缺席', '提前走'],
    en: ['day off', 'time off', 'sick', 'fever', 'cold', 'doctor', 'appointment', 'under the weather', 'reschedule', 'postpone', 'cancel', 'make it', 'leave early', 'work from home', 'remote', 'emergency', 'family matter', 'cover for'],
    ja: ['休み', '有給', '病欠', '体調', '熱', '風邪', '病院', '医者', '用事', '予定', '変更', '延期', 'キャンセル', '行けない', '早退', 'リモート', '在宅', '欠席', '急用'],
    es: ['día libre', 'vacaciones', 'enfermo', 'fiebre', 'resfriado', 'médico', 'cita', 'reprogramar', 'posponer', 'cancelar', 'no puedo ir', 'salir temprano', 'teletrabajo', 'emergencia', 'permiso'],
    fr: ['congé', 'jour off', 'malade', 'fièvre', 'rhume', 'médecin', 'rendez-vous', 'reporter', 'annuler', 'venir', 'partir tôt', 'télétravail', 'urgence', 'absent', 'repos'],
    de: ['urlaub', 'frei', 'krank', 'fieber', 'erkältet', 'arzt', 'termin', 'verschieben', 'absagen', 'schaffe es nicht', 'früher gehen', 'homeoffice', 'notfall', 'abwesend'],
    ko: ['휴가', '연차', '병가', '아파', '열이', '감기', '병원', '의사', '일정', '미루', '취소', '못 가', '조퇴', '재택', '급한 일', '결석', '쉬어야'],
  },
  表达意见: {
    zh: ['我觉得', '我认为', '在我看来', '同意', '反对', '说实话', '老实说', '不一定', '有道理', '看情况', '建议', '不如', '其实', '确实', '未必', '倾向', '看法', '观点'],
    en: ['think', 'believe', 'opinion', 'honestly', 'actually', 'agree', 'disagree', 'point', 'sense', 'depends', 'suggest', 'prefer', 'rather', 'personally', 'fair enough', 'doubt', 'perspective', 'totally', 'not sure', 'if you ask me'],
    ja: ['思う', '意見', '正直', '実は', '賛成', '反対', '同意', 'なるほど', '場合による', '提案', 'ほうが', '個人的', '確か', '疑問', '視点', 'そうかな', '気がする', '悪くない'],
    es: ['creo', 'pienso', 'opinión', 'honestamente', 'de acuerdo', 'desacuerdo', 'sentido', 'depende', 'sugiero', 'prefiero', 'personalmente', 'dudo', 'verdad', 'razón', 'parece'],
    fr: ['pense', 'crois', 'avis', 'honnêtement', 'd\'accord', 'pas d\'accord', 'sens', 'dépend', 'suggère', 'préfère', 'personnellement', 'doute', 'raison', 'semble', 'franchement'],
    de: ['denke', 'glaube', 'meinung', 'ehrlich', 'stimme zu', 'dagegen', 'sinn', 'kommt drauf an', 'vorschlagen', 'lieber', 'persönlich', 'zweifle', 'recht', 'finde', 'eigentlich'],
    ko: ['생각', '의견', '솔직히', '사실', '동의', '반대', '맞아', '따라 달라', '제안', '차라리', '개인적', '글쎄', '이해해', '느낌', '같은데'],
  },
};

export const isBuiltinScene = (query: string): query is SceneChip =>
  (SCENE_CHIPS as readonly string[]).includes(query.trim());

/** 取内置场景某语种的词表；未单列语种（如 no / it / pt）退回 en 词表。
 *  zh 字段 = 译文检索词，跟界面语言：中文界面用中文词表，英文界面用英文词表（译文缓存是英文）。 */
export function sceneTermsFor(chip: SceneChip, lang: string, uiLang: 'zh' | 'en' = 'zh'): { target: string[]; zh: string[] } {
  const lex = SCENE_LEXICONS[chip];
  const key = lang.toLowerCase().split(/[-_]/)[0] as keyof SceneLexicon;
  const target = (key !== 'zh' && key in lex) ? lex[key] : lex.en;
  return { target, zh: uiLang === 'en' ? lex.en : lex.zh };
}

/** 自由输入词拆分（没配 AI 时的本地关键词兜底）。英文界面下拉丁词（≥3 个字母）也拿去匹配英文译文。 */
export function extractQueryTerms(query: string, uiLang: 'zh' | 'en' = 'zh'): { target: string[]; zh: string[] } {
  const clean = query.trim();
  if (!clean) return { target: [], zh: [] };
  const rawParts = clean
    .split(/[\s,，、。？！?!;；/|+]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2 || /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(s));
  const target: string[] = [];
  const zh: string[] = [];
  for (const p of rawParts) {
    if (/[\u3400-\u9fff]/.test(p) && !/[\u3040-\u30ff]/.test(p)) {
      zh.push(p);
      // 较长的中文短语同时拆出 2 字片段，提升命中率
      if (p.length >= 4 && p.length <= 12) {
        for (let i = 0; i <= p.length - 2; i += 2) zh.push(p.slice(i, i + 2));
      }
    } else {
      target.push(p);
      if (uiLang === 'en' && /^[a-z][a-z'-]{2,}$/i.test(p)) zh.push(p);
    }
  }
  if (!target.length && !zh.length) {
    target.push(clean);
    zh.push(clean);
  }
  return { target: [...new Set(target)], zh: [...new Set(zh)] };
}

export interface SceneSearchDeps extends PickerDeps {
  readKeywordsSummary?: (recordId: string, subtitleText: string) => Promise<string>;
}

interface ScoredSceneCandidate {
  item: DrillItem;
  score: number;
  videoId: string;
  lineIndex: number;
}

const DICT_LANGS = new Set<DictLang>(['en', 'es', 'fr', 'de', 'ja', 'no']);
const toDictLang = (lang: string): DictLang => {
  const base = lang.toLowerCase().split(/[-_]/)[0] as DictLang;
  return DICT_LANGS.has(base) ? base : 'en';
};

function matchTargetLine(
  text: string,
  lang: string,
  singleLemmas: Set<string>,
  phrases: string[],
): number {
  let hits = 0;
  const matched = new Set<string>();
  if (singleLemmas.size > 0) {
    const tokens = lemmatizeTokens(text, toDictLang(lang));
    for (const tok of tokens) {
      if (singleLemmas.has(tok) && !matched.has(tok)) {
        matched.add(tok);
        hits++;
      }
    }
  }
  for (const ph of phrases) {
    if (matched.has(ph)) continue;
    if (findWord(text, ph) >= 0) {
      matched.add(ph);
      hits++;
    }
  }
  return hits;
}

function matchZhLine(zhText: string | null, zhTerms: string[]): number {
  if (!zhText || !zhTerms.length) return 0;
  const hay = zhText.toLowerCase();
  let hits = 0;
  for (const t of zhTerms) {
    if (!t) continue;
    const term = t.toLowerCase();
    // 拉丁字母词（英文界面的译文检索词）按整词匹配，免得 ice 命中 price；中文照旧子串。
    if (/^[a-z][a-z\s'-]*$/.test(term)) {
      if (new RegExp(`\\b${term}\\b`).test(hay)) hits++;
    } else if (hay.includes(term)) hits++;
  }
  return hits;
}

/** 本地扫全库字幕（lemmatize + 短语匹配）+ 已缓存译文 + 关键词摘要，返回前 limit 句（默认不相邻、防单集霸屏）。 */
export async function scanSceneCandidates(
  lang: string,
  terms: { target: string[]; zh: string[] },
  opts: { label: string; limit: number; hasAi?: boolean; videoId?: string },
  deps: SceneSearchDeps = {},
): Promise<DrillItem[]> {
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const hasAi = opts.hasAi ?? (deps.hasAi ? deps.hasAi() : !!aiRouter('translate'));

  const fetchRecords = async (): Promise<VideoRecord[]> => {
    if (opts.videoId) {
      if (deps.getVideo) {
        const one = await deps.getVideo(opts.videoId);
        return one ? [one] : [];
      }
      if (!deps.listVideos) {
        const one = await getVideoRecord(opts.videoId);
        return one ? [one] : [];
      }
    }
    return (deps.listVideos ?? getAllVideoRecords)();
  };

  const [records, cards, excluded] = await Promise.all([
    fetchRecords(),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readExcluded ?? readSpeakExcluded)(),
  ]);

  const langRecords = records.filter(r =>
    isEligibleRecord(r, uiLang)
    && resolveDrillLang(r) === lang
    && (!opts.videoId || r.id === opts.videoId),
  );
  if (!langRecords.length) return [];

  const cardsByVideo = new Map<string, ReviewCard[]>();
  for (const c of cards) {
    if (!c.videoId) continue;
    const arr = cardsByVideo.get(c.videoId) ?? [];
    arr.push(c);
    cardsByVideo.set(c.videoId, arr);
  }

  const singleLemmas = new Set<string>();
  const phrases: string[] = [];
  for (const raw of terms.target) {
    const clean = raw.trim();
    if (!clean) continue;
    const isMulti = /\s/.test(clean) || /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(clean);
    if (isMulti) {
      phrases.push(clean);
    } else {
      phrases.push(clean);
      for (const tok of lemmatizeTokens(clean, toDictLang(lang))) singleLemmas.add(tok);
    }
  }
  const zhTerms = terms.zh.map(s => s.trim()).filter(Boolean);
  if (!singleLemmas.size && !phrases.length && !zhTerms.length) return [];

  const readKw = deps.readKeywordsSummary ?? (async (id: string, srt: string) => {
    const kw = await readKeywords(id, srt).catch(() => null);
    if (!kw) return '';
    return [kw.summary, ...kw.words.map(w => `${w.word} ${w.meaning}`)].join(' ');
  });

  const bundles = (
    await Promise.all(langRecords.map(async (r: VideoRecord) => {
      const [ep, kwText] = await Promise.all([
        loadEpisodeBundle(r, cardsByVideo.get(r.id) ?? [], transTo, deps),
        readKw(r.id, r.subtitleText).catch(() => ''),
      ]);
      return ep ? { ep, kwText } : null;
    }))
  ).filter((x): x is { ep: EpisodeBundle; kwText: string } => !!x);

  const scored: ScoredSceneCandidate[] = [];
  for (const { ep, kwText } of bundles) {
    const epKwHits = kwText
      ? matchTargetLine(kwText, lang, singleLemmas, phrases) + matchZhLine(kwText, zhTerms)
      : 0;
    const epBoost = Math.min(12, epKwHits * 4);

    for (let i = 0; i < ep.lines.length; i++) {
      const line = ep.lines[i];
      const key = lineDrillKey(ep.record.id, line.startTime);
      if (!isEligibleLine({
        text: line.text,
        lang: ep.lang,
        lineIndex: i,
        totalLines: ep.lines.length,
        sourceKind: ep.sourceKind,
        level: ep.levels?.[i],
        excluded: !!excluded[key],
      })) continue;

      const zh = ep.trans?.[i] ?? null;
      if (!hasAi && (!zh || !zh.trim())) continue;

      const targetHits = matchTargetLine(line.text, ep.lang, singleLemmas, phrases);
      const zhHits = matchZhLine(zh, zhTerms);
      if (targetHits === 0 && zhHits === 0) continue;

      const score = targetHits * 22 + zhHits * 15 + epBoost + scoreLine(line.text, ep.lang, ep.sourceKind) * 0.4;
      scored.push({
        item: makeMaterialDrillItem(ep, i, 'scene', opts.label),
        score,
        videoId: ep.record.id,
        lineIndex: i,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const maxPerEp = bundles.length >= 3 ? Math.max(3, Math.ceil(opts.limit / 3)) : opts.limit;
  const picked: DrillItem[] = [];
  const seenText = new Set<string>();
  const epLines = new Map<string, number[]>();

  for (const cand of scored) {
    if (picked.length >= opts.limit) break;
    const norm = normalizeTextForDedup(cand.item.text);
    if (!norm || seenText.has(norm)) continue;
    const prev = epLines.get(cand.videoId) ?? [];
    if (prev.length >= maxPerEp) continue;
    if (prev.some(li => Math.abs(li - cand.lineIndex) <= 1)) continue;
    picked.push(cand.item);
    seenText.add(norm);
    prev.push(cand.lineIndex);
    epLines.set(cand.videoId, prev);
  }
  return picked;
}
