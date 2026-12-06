// 纯 TS 网页正文抽取（Readability 启发式）与网址规范化（零 Tauri / DOM 依赖，桌/移/Node 通用）。

export type NormalizedUrlResult =
  | { ok: true; url: string; upgradedFromHttp: boolean }
  | { ok: false; reason: 'empty' | 'invalid' | 'unsupported_protocol' };

export interface ExtractedArticle {
  title: string;
  paragraphs: string[];
  text: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  copy: '©', reg: '®', trade: '™', middot: '·', bull: '•',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith('#')) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

/** Normalize user-entered article URL; upgrades `http://` to `https://` and rejects non-HTTP(S) schemes. */
export function normalizeArticleUrl(input: string): NormalizedUrlResult {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, reason: 'empty' };

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  const candidate = hasScheme ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'unsupported_protocol' };
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return { ok: false, reason: 'invalid' };
  }
  const upgradedFromHttp = parsed.protocol === 'http:';
  if (upgradedFromHttp) parsed.protocol = 'https:';
  return { ok: true, url: parsed.toString(), upgradedFromHttp };
}

const STRIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'iframe',
  'nav', 'header', 'footer', 'aside', 'form', 'menu', 'dialog',
]);
const CONTAINER_TAGS = new Set(['article', 'main', 'section', 'div', 'body']);
const STRUCT_TAGS = new Set(['article', 'main', 'section', 'div', 'body', 'ul', 'ol']);
const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li', 'pre']);
const POSITIVE_HINT = /\b(article|content|entry|post|story|prose|markdown|body|main|text|reading)\b/i;
const NEGATIVE_HINT = /\b(nav|menu|sidebar|side-bar|footer|header|comment|share|social|promo|advert|ad-|ads|banner|cookie|popup|modal|related|recommend|breadcrumb|widget|toolbar|subscribe)\b/i;

function stripTagsAndDecode(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\u00a0\r\n]+/g, ' ')
    .trim();
}

function visibleTextLen(raw: string): number {
  if (!raw) return 0;
  const decoded = raw.includes('&') ? decodeHtmlEntities(raw) : raw;
  return decoded.replace(/[ \t\u00a0\r\n]+/g, ' ').trim().length;
}

// End of the tag whose name ends at `from`: the first `>` outside a quoted attribute value
// (a quote only opens right after `=`), or -1 when a value quote never closes.
function findTagEnd(html: string, from: number, lastQuote: { '"': number; "'": number }): number {
  let afterEq = false;
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (c === '>') return i;
    if (c === '=') { afterEq = true; continue; }
    if (afterEq && (c === '"' || c === "'")) {
      if (i >= lastQuote[c]) return -1;
      i = html.indexOf(c, i + 1);
      afterEq = false;
      continue;
    }
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r' && c !== '\f') afterEq = false;
  }
  return -1;
}

function escapeQuotedAngles(tag: string): string {
  return tag.replace(/(=\s*)("[^"]*"|'[^']*')/g, (_, eq: string, v: string) =>
    eq + v.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

// Single-pass linear-time raw-text (<script>/<style>) and HTML comment stripper.
// Matches HTML5 DATA-state precedence: every start tag is skipped as a whole (so `<script>` or `<!--`
// written inside a quoted attribute value is just text), `<script>`/`<style>` consume raw text up to
// their literal closing tag (ignoring `<!--`, `<iframe`, or `'<script></scr'+'ipt>'` inside JS/CSS),
// while `<!--` outside raw-text elements consumes up to `-->` (ignoring commented-out `<script>`).
function stripRawTextAndComments(html: string): string {
  const tokenRe = /<!--|<\/?([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/g;
  const scriptCloseRe = /<\/script(?:[\t\n\f\r /][^>]*)?>/gi;
  const styleCloseRe = /<\/style(?:[\t\n\f\r /][^>]*)?>/gi;
  const lastQuote = { '"': html.lastIndexOf('"'), "'": html.lastIndexOf("'") };
  const out: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0] === '<!--') {
      out.push(html.slice(cursor, m.index));
      const end = html.indexOf('-->', m.index + 4);
      if (end < 0) {
        cursor = html.length;
        break;
      }
      out.push(' ');
      cursor = end + 3;
      tokenRe.lastIndex = cursor;
      continue;
    }

    const attrsStart = m.index + m[0].length;
    let openEnd = findTagEnd(html, attrsStart, lastQuote);
    if (openEnd < 0) openEnd = html.indexOf('>', attrsStart);
    if (openEnd < 0) break;
    tokenRe.lastIndex = openEnd + 1;
    const tag = m[1].toLowerCase();
    if (m[0][1] === '/' || (tag !== 'script' && tag !== 'style')) {
      // Later stages end a tag at its first `>`: hand them the tag with `<` / `>` inside
      // quoted values escaped, so `title="a > <nav>"` can't cut it short or open a fake tag.
      const full = html.slice(m.index, openEnd + 1);
      if (full.indexOf('<', 1) >= 0 || full.indexOf('>') < full.length - 1) {
        out.push(html.slice(cursor, m.index), escapeQuotedAngles(full));
        cursor = openEnd + 1;
      }
      continue;
    }

    out.push(html.slice(cursor, m.index));
    const rawAttrs = html.slice(attrsStart, openEnd);
    if (/(?:^|[\s"'])\/$/.test(rawAttrs.trimEnd())) {
      out.push(' ');
      cursor = openEnd + 1;
      continue;
    }

    const closeRe = tag === 'script' ? scriptCloseRe : styleCloseRe;
    closeRe.lastIndex = openEnd + 1;
    const cm = closeRe.exec(html);
    if (!cm) {
      cursor = html.length;
      break;
    }
    out.push(' ');
    cursor = cm.index + cm[0].length;
    tokenRe.lastIndex = cursor;
  }

  if (cursor < html.length) out.push(html.slice(cursor));
  return out.join('');
}

// Remove paired boilerplate tags (nav/header/footer/aside/iframe/...) after raw script/style and comments are stripped.
function removeIgnoredElements(html: string): string {
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^>]*)?)>/g;
  const out: string[] = [];
  const skipStack: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;

  while ((m = tagRe.exec(html)) !== null) {
    const [full, slash, rawName, rawAttrs = ''] = m;
    const selfClose = rawAttrs.trimEnd().endsWith('/');
    const name = rawName.toLowerCase();
    if (skipStack.length === 0) {
      out.push(html.slice(cursor, m.index));
    }
    cursor = m.index + full.length;

    if (!slash && !selfClose && STRIP_TAGS.has(name)) {
      skipStack.push(name);
    } else if (slash && skipStack.length > 0) {
      const idx = skipStack.lastIndexOf(name);
      if (idx >= 0) skipStack.length = idx;
    } else if (skipStack.length === 0) {
      out.push(full);
    }
  }
  if (skipStack.length === 0) out.push(html.slice(cursor));
  return out.join('');
}

interface ContainerSpan {
  innerStart: number;
  innerEnd: number;
}

interface OpenContainer {
  tag: string;
  attrs: string;
  innerStart: number;
  textLen: number;
  rawTextLen: number;
  linkLen: number;
  paraCount: number;
}

function scoreContainer(c: OpenContainer): number {
  const totalLen = c.textLen > 0 ? c.textLen : c.rawTextLen;
  if (totalLen < 30) return -Infinity;

  const linkDensity = Math.min(1, c.linkLen / totalLen);
  if (linkDensity > 0.55) return -Infinity;

  const pRatio = c.rawTextLen > 0 ? Math.min(1, totalLen / c.rawTextLen) : 0;
  let score = totalLen * (1 - linkDensity) * (0.5 + 0.5 * pRatio);
  score += Math.min(c.paraCount, 25) * 35;
  if (c.tag === 'article') score *= 1.5;
  else if (c.tag === 'main' || /\brole=["']?main["']?/i.test(c.attrs)) score *= 1.35;
  else if (c.tag === 'body') score *= 0.65;

  if (POSITIVE_HINT.test(c.attrs)) score *= 1.25;
  if (NEGATIVE_HINT.test(c.attrs)) score *= 0.25;
  return score;
}

// Single-pass O(N) container scoring: avoids O(depth * N) substring copies and quadratic regex/stack scans.
function findBestContainer(html: string): ContainerSpan | null {
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^>]*)?)>/g;
  const stack: OpenContainer[] = [];
  const tagPositions = new Map<string, number[]>();
  let activeBlock: string | null = null;
  let activeBlockDepth = 0;
  let activeBlockListDepth = 0;
  let listDepth = 0;
  let blockTextLen = 0;
  let inLinkDepth = 0;
  let cursor = 0;
  let best: ContainerSpan | null = null;
  let bestScore = -Infinity;

  const flushBlock = (keepOpen = false) => {
    if (activeBlock && blockTextLen >= 2 && stack.length > 0) {
      const targetIdx = activeBlockDepth > 0 && activeBlockDepth <= stack.length ? activeBlockDepth - 1 : stack.length - 1;
      const target = stack[targetIdx];
      target.textLen += blockTextLen;
      target.paraCount += 1;
    }
    blockTextLen = 0;
    if (!keepOpen) activeBlock = null;
  };

  const closeContainerAt = (idx: number, endPos: number) => {
    if (activeBlock && activeBlockDepth > idx) flushBlock(false);
    for (let k = stack.length - 1; k >= idx; k--) {
      const open = stack.pop()!;
      tagPositions.get(open.tag)!.pop();
      const score = scoreContainer(open);
      if (score > bestScore) {
        bestScore = score;
        best = { innerStart: open.innerStart, innerEnd: endPos };
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        parent.textLen += open.textLen;
        parent.rawTextLen += open.rawTextLen;
        parent.linkLen += open.linkLen;
        parent.paraCount += open.paraCount;
      }
    }
  };

  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    if (m.index > cursor && stack.length > 0) {
      const chunkLen = visibleTextLen(html.slice(cursor, m.index));
      if (chunkLen > 0) {
        const top = stack[stack.length - 1];
        top.rawTextLen += chunkLen;
        if (activeBlock) blockTextLen += chunkLen;
        if (inLinkDepth > 0) top.linkLen += chunkLen;
      }
    }
    const [full, slash, rawName, rawAttrs = ''] = m;
    const tagEnd = m.index + full.length;
    cursor = tagEnd;
    const tag = rawName.toLowerCase();
    const selfClose = rawAttrs.trimEnd().endsWith('/');

    if (tag === 'a') {
      if (!slash && !selfClose) inLinkDepth++;
      else if (slash && inLinkDepth > 0) inLinkDepth--;
      continue;
    }
    if (tag === 'br') {
      if (activeBlock) flushBlock(true);
      continue;
    }
    if (tag === 'ul' || tag === 'ol') {
      if (!slash && !selfClose) {
        listDepth++;
      } else if (slash && listDepth > 0) {
        listDepth--;
        if (activeBlock === 'li' && listDepth < activeBlockListDepth) flushBlock(false);
      }
      continue;
    }

    if (activeBlock) {
      if (slash && tag === activeBlock) {
        flushBlock(false);
      } else if (!slash && !selfClose && activeBlock === 'p' && BLOCK_TAGS.has(tag)) {
        flushBlock(false);
        activeBlock = tag;
        activeBlockDepth = stack.length;
        activeBlockListDepth = listDepth;
      } else if (!slash && !selfClose && tag === activeBlock) {
        flushBlock(false);
        activeBlock = tag;
        activeBlockDepth = stack.length;
        activeBlockListDepth = listDepth;
      }
    } else if (!slash && !selfClose && BLOCK_TAGS.has(tag)) {
      activeBlock = tag;
      blockTextLen = 0;
      activeBlockDepth = stack.length;
      activeBlockListDepth = listDepth;
    }

    if (CONTAINER_TAGS.has(tag)) {
      if (!slash && !selfClose) {
        const pos = stack.length;
        stack.push({ tag, attrs: rawAttrs, innerStart: tagEnd, textLen: 0, rawTextLen: 0, linkLen: 0, paraCount: 0 });
        let list = tagPositions.get(tag);
        if (!list) { list = []; tagPositions.set(tag, list); }
        list.push(pos);
      } else if (slash) {
        const positions = tagPositions.get(tag);
        if (positions && positions.length > 0) {
          closeContainerAt(positions[positions.length - 1], m.index);
        }
      }
    }
  }

  if (cursor < html.length && stack.length > 0) {
    const chunkLen = visibleTextLen(html.slice(cursor));
    if (chunkLen > 0) {
      const top = stack[stack.length - 1];
      top.rawTextLen += chunkLen;
      if (activeBlock) blockTextLen += chunkLen;
      if (inLinkDepth > 0) top.linkLen += chunkLen;
    }
  }
  if (stack.length > 0) closeContainerAt(0, html.length);
  return best;
}

// Single-pass O(N) paragraph extractor (preserves nested <div> inside <p>/<li> while closing unclosed blocks linearly).
function extractParagraphsFromFragment(fragment: string): string[] {
  const cleaned = fragment.replace(/<br\s*\/?>/gi, '\n');
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^>]*)?)>/g;
  const paras: string[] = [];
  const openStruct: string[] = [];
  const structPos = new Map<string, number[]>();
  let activeBlock: { tag: string; start: number; depth: number } | null = null;

  const flushBlock = (endIdx: number) => {
    if (!activeBlock) return;
    const rawBlock = cleaned.slice(activeBlock.start, endIdx);
    activeBlock = null;
    for (const sub of rawBlock.split('\n')) {
      const text = stripTagsAndDecode(sub);
      if (text.length >= 2) paras.push(text);
    }
  };

  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cleaned)) !== null) {
    const [full, slash, rawName, rawAttrs = ''] = m;
    const tag = rawName.toLowerCase();
    const selfClose = rawAttrs.trimEnd().endsWith('/');
    const tagEnd = m.index + full.length;

    if (STRUCT_TAGS.has(tag)) {
      if (!slash && !selfClose) {
        const pos = openStruct.length;
        openStruct.push(tag);
        let list = structPos.get(tag);
        if (!list) { list = []; structPos.set(tag, list); }
        list.push(pos);
      } else if (slash) {
        const positions = structPos.get(tag);
        if (positions && positions.length > 0) {
          const idx = positions[positions.length - 1];
          while (openStruct.length > idx) {
            const popped = openStruct.pop()!;
            structPos.get(popped)!.pop();
          }
          if (activeBlock && (activeBlock.tag === 'p' || activeBlock.tag === 'li') && idx < activeBlock.depth) {
            flushBlock(m.index);
          }
        }
      }
      continue;
    }

    if (activeBlock) {
      if (slash && tag === activeBlock.tag) {
        flushBlock(m.index);
      } else if (!slash && !selfClose && activeBlock.tag === 'p' && BLOCK_TAGS.has(tag)) {
        flushBlock(m.index);
        activeBlock = { tag, start: tagEnd, depth: openStruct.length };
      } else if (!slash && !selfClose && tag === activeBlock.tag) {
        flushBlock(m.index);
        activeBlock = { tag, start: tagEnd, depth: openStruct.length };
      }
    } else if (!slash && !selfClose && BLOCK_TAGS.has(tag)) {
      activeBlock = { tag, start: tagEnd, depth: openStruct.length };
    }
  }
  flushBlock(cleaned.length);

  if (paras.length === 0) {
    const fallback = cleaned
      .replace(/<\/(div|section|article|tr|dt|dd)>/gi, '\n')
      .split('\n')
      .map(stripTagsAndDecode)
      .filter(s => s.length >= 2);
    paras.push(...fallback);
  }

  // Deduplicate adjacent identical paragraphs.
  return paras.filter((p, i) => i === 0 || p !== paras[i - 1]);
}

function extractTitle(rawHtml: string, sourceUrl?: string): string {
  const head = rawHtml.length > 200_000 ? rawHtml.slice(0, 200_000) : rawHtml;
  const og = /<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i.exec(head)
    ?? /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:title|twitter:title)["']/i.exec(head);
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(head);
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);

  const fromH1 = h1 ? stripTagsAndDecode(h1[1]) : '';
  const fromOg = og ? decodeHtmlEntities(og[1]).trim() : '';
  const fromTitle = titleTag ? stripTagsAndDecode(titleTag[1]).replace(/\s+[|\-–—·]\s+[^|\-–—·]{1,40}$/, '').trim() : '';

  const picked = (fromH1.length >= 3 && fromH1.length <= 160 ? fromH1 : '')
    || fromOg
    || fromTitle;
  if (picked) return picked;

  if (sourceUrl) {
    try { return new URL(sourceUrl).hostname; } catch { /* ignore */ }
  }
  return '';
}

/** Extract clean title and main-body paragraphs from raw HTML (Readability-style). */
export function extractArticleFromHtml(html: string, sourceUrl?: string): ExtractedArticle {
  if (!html || !html.trim()) return { title: '', paragraphs: [], text: '' };
  const noRaw = stripRawTextAndComments(html);
  const title = extractTitle(noRaw, sourceUrl);
  const cleaned = removeIgnoredElements(noRaw);
  const best = findBestContainer(cleaned);

  let paragraphs = best
    ? extractParagraphsFromFragment(cleaned.slice(best.innerStart, best.innerEnd))
    : extractParagraphsFromFragment(cleaned);

  // Drop leading paragraph if it merely repeats the extracted title.
  if (title && paragraphs.length > 1 && paragraphs[0].toLowerCase() === title.toLowerCase()) {
    paragraphs = paragraphs.slice(1);
  }

  return { title, paragraphs, text: paragraphs.join('\n\n') };
}
