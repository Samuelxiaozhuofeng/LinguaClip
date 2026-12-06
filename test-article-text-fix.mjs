// 回归自检：A4-1（webClipper 原始文本剥离 script/style、属性里的标签字样不吞正文）、A4-9（parseSRT 只删成对 / 已知字幕标记，保留泛型与不等式，章节句数一致）。
/**
 * Run with: node test-article-text-fix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `article-text-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/webClipper';",
      "export * from './utils/srtParser';",
      "export * from './utils/bookChapters';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const fetch = globalThis.fetch;
          export const convertFileSrc = p => p;
          export const invoke = async () => null;
          export const Channel = class { constructor(fn){ this.onmessage = fn; } };
          export const homeDir = async () => '/mock-home';
          export const join = async (...p) => p.join('/');
          export const getCurrentWebview = () => ({});
          export const getCurrentWindow = () => ({});
          export const listen = async () => () => {};
          export const open = async () => null;
          export const save = async () => null;
          export const openUrl = async () => {};
          export const revealItemInDir = async () => {};
          export const exists = async () => false;
          export const readFile = async () => new Uint8Array();
          export const readTextFile = async () => '';
          export const remove = async () => {};
          export const check = async () => null;
          export const relaunch = async () => {};
          export const getVersion = async () => '0.0.0';
        `,
      }));
    },
  }],
});

const M = await import(out);

const failures = [];
async function runCase(name, fn) {
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// =========================================================================
// A4-1: webClipper strips <script>/<style> as raw text before comment/tag parsing
// =========================================================================
await runCase('A4-1a: loader script with concatenated </scr+\'ipt>', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Loader Test</title>
      <script>
        (function(){
          document.write('<script src="https://cdn.example/boot.js"></scr'+'ipt>');
        })();
      </script>
    </head>
    <body>
      <article>
        <h1>Loader Test</h1>
        <p>First real paragraph of the article that must never be swallowed by a script loader.</p>
        <p>Second real paragraph with plenty of words so readability scores it cleanly.</p>
      </article>
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/loader');
  assert.equal(res.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res.paragraphs)}`);
  assert.ok(res.text.includes('First real paragraph'), 'body preserved after concatenated script loader');
  assert.ok(!res.text.includes('document.write'), 'script content excluded');
});

await runCase('A4-1b: script string containing <iframe without closing tag', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Iframe In Script</title>
      <script>
        const embed = '<iframe src="https://ads.example/widget" width="300">';
        window.__embed = embed;
      </script>
    </head>
    <body>
      <main>
        <article>
          <h1>Iframe In Script</h1>
          <p>The morning train glided along the misty river valley while commuters sipped warm tea.</p>
          <p>Reading real articles daily builds lasting fluency far better than isolated flashcards.</p>
        </article>
      </main>
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/iframe-script');
  assert.equal(res.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res.paragraphs)}`);
  assert.ok(res.text.includes('morning train glided'), 'body preserved after <iframe in script');
  assert.ok(!res.text.includes('ads.example'), 'script excluded');
});

await runCase('A4-1c: script containing "<!--" with no closing "-->"', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Unclosed Comment In Script</title>
      <script>
        const htmlCommentStart = "<!--";
        function isComment(s) { return s.startsWith(htmlCommentStart); }
      </script>
    </head>
    <body>
      <article>
        <h1>Unclosed Comment In Script</h1>
        <p>Every paragraph after the script tag must survive intact even when JS mentions an HTML comment token.</p>
        <p>This second paragraph confirms the entire document tail was not swallowed.</p>
      </article>
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/comment-script');
  assert.equal(res.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res.paragraphs)}`);
  assert.ok(res.text.includes('Every paragraph after the script tag'), 'body preserved after unclosed <!-- in script');
});

await runCase('A4-1d: script "<!--" with a real HTML comment later after the article', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <script>var token = "<!--";</script>
    </head>
    <body>
      <article>
        <p>Middle body paragraph sitting between a script comment literal and a trailing HTML comment.</p>
        <p>Another real paragraph that must remain visible in the extracted output.</p>
      </article>
      <!-- real footer comment -->
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/mid-comment');
  assert.equal(res.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res.paragraphs)}`);
  assert.ok(res.text.includes('Middle body paragraph'), 'article between script <!-- and later --> preserved');
});

await runCase('A4-1e: <style> with "<!--" and "<iframe " plus uppercase <SCRIPT>/<STYLE>', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <STYLE>.x::before { content: "<!-- <iframe src='bad'>"; }</STYLE>
      <SCRIPT TYPE="text/javascript">var a = "<iframe "; var b = "<!--"; var c = '<script src=a.js></scr'+'ipt>';</SCRIPT>
    </head>
    <body>
      <!-- <script> commented-out legacy script without closing tag -->
      <article>
        <p>Article body after raw style, uppercase script, and commented-out script tag.</p>
        <p>Second paragraph confirming clean extraction in all raw-text combinations.</p>
      </article>
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/style-upper');
  assert.equal(res.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res.paragraphs)}`);
  assert.ok(res.text.includes('Article body after raw style'));
  assert.ok(!res.text.includes('commented-out legacy'));
});

await runCase('A4-1f: <script> containing <h1> does not hijack extracted title', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <script>const tmpl = "<h1>Fake Script Heading</h1>";</script>
      <title>Real Headline | Daily</title>
    </head>
    <body>
      <article>
        <h1>Real Headline</h1>
        <p>The genuine article body begins right here with clear prose for language learners.</p>
      </article>
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/title');
  assert.equal(res.title, 'Real Headline');
  assert.deepEqual(res.paragraphs, ['The genuine article body begins right here with clear prose for language learners.']);
});

await runCase('A4-1g: "<script>" / "<!--" / "<style" inside quoted attribute values never swallow the body', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <meta name="description" content="Using <script> tags">
      <meta property="og:title" content='Comments start with <!-- in HTML'>
      <link rel="x" title="<style> sheet" href="/a.css">
    </head>
    <body>
      <article>
        <h1>Attribute Text</h1>
        <p>The first paragraph must survive even though a meta tag mentions a script tag.</p>
        <p>The second paragraph proves the tail of the document was not swallowed at all.</p>
      </article>
    </body>
  </html>`;
  const res = M.extractArticleFromHtml(html, 'https://example.com/attr');
  assert.equal(res.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res.paragraphs)}`);
  assert.ok(res.text.includes('The second paragraph proves'), 'body preserved');
  const withScript = html.replace('</head>', '<script data-x="a>b">var hidden = 1;</script></head>');
  const res2 = M.extractArticleFromHtml(withScript, 'https://example.com/attr');
  assert.equal(res2.paragraphs.length, 2, `got paragraphs: ${JSON.stringify(res2.paragraphs)}`);
  assert.ok(!res2.text.includes('hidden'), 'real script content still excluded');
});

await runCase('A4-1h: quoted attributes on body tags never leak into or swallow paragraphs', () => {
  const page = attr => `<!doctype html><html><head><title>T</title></head><body><article>
    <h1>Quoted Attributes</h1>
    <p ${attr}>First real paragraph that belongs to this article and must stay whole.</p>
    <p>Second real paragraph with enough words to be scored as the article body.</p>
  </article></body></html>`;
  const want = [
    'First real paragraph that belongs to this article and must stay whole.',
    'Second real paragraph with enough words to be scored as the article body.',
  ];
  for (const attr of ['title="Using <script> here"', 'title="a > <nav>"', "data-x='<aside> b > c'", 'title="<!-- not a comment"']) {
    const res = M.extractArticleFromHtml(page(attr), 'https://example.com/q');
    assert.deepEqual(res.paragraphs, want, `attr ${attr}: ${JSON.stringify(res.paragraphs)}`);
  }
});

await runCase('A4-1i: <script.js>, <script_foo>, <style:theme> in prose are not raw-text elements', () => {
  for (const tok of ['<script.js>', '<script_foo>', '<style:theme>']) {
    const html = `<html><body><article><p>First paragraph mentions ${tok} in prose for this test.</p><p>Second important paragraph with plenty of real article content to keep.</p><p>Third important paragraph with more details for the reader.</p></article></body></html>`;
    const res = M.extractArticleFromHtml(html, 'https://example.com/tok');
    assert.equal(res.paragraphs.length, 3, `${tok}: ${JSON.stringify(res.paragraphs)}`);
    assert.ok(res.paragraphs[2].startsWith('Third important paragraph'), tok);
  }
});

// =========================================================================
// A4-9: parseSRT strips only known subtitle styling tags & VTT timestamps,
//       preserving plain-text angle brackets (math, generics, old articles)
// =========================================================================
const srtOf = (...texts) =>
  texts.map((text, i) => `${i + 1}\n00:00:${String(i * 3).padStart(2, '0')},000 --> 00:00:${String(i * 3 + 2).padStart(2, '0')},000\n${text}`).join('\n\n') + '\n';

await runCase('A4-9a: math inequalities and angle brackets preserved in parseSRT', () => {
  const lines = [
    'Check x < 10 and y > 20 today.',
    'Verify 0 < x < 1 and a < b && c > d.',
    'if (a<b && c>d) return true;',
    'if (a<b and c>d) return true;',
    '<Important Note>',
  ];
  const parsed = M.parseSRT(srtOf(...lines));
  assert.deepEqual(parsed.map(s => s.text), lines);
});

await runCase('A4-9b: programming generics like List<String> preserved in parseSRT', () => {
  const lines = [
    'Use List<String> and Map<String, List<Integer>> in Java.',
    'Rust uses Vec<u8>, Option<T>, Box<B>, and List<S>.',
    'HTML uses <html> and <div class="card"> elements.',
  ];
  const parsed = M.parseSRT(srtOf(...lines));
  assert.deepEqual(parsed.map(s => s.text), lines);
});

await runCase('A4-9c: known SRT / YouTube / WebVTT tags and inline timestamps still stripped', () => {
  const cases = [
    ['<i>Hello italic</i> and <b>bold</b> and <u>under</u> and <s>strike</s>.', 'Hello italic and bold and under and strike.'],
    ['<I>Upper</I> and <B>Case</B>.', 'Upper and Case.'],
    ['<font color="#ffff00">Yellow</font> and <FONT COLOR=#00ff00 size="14" face=\'Arial\'>Green</FONT>.', 'Yellow and Green.'],
    ['Hello<00:00:01.000><c> world</c><00:00:01.500><c.colorCCCCCC> today</c>', 'Hello world today'],
    ['<00:01.250>Short VTT <01:02:03,450>timestamp', 'Short VTT timestamp'],
    ['<v Roger Bingham>Welcome everyone.</v>', 'Welcome everyone.'],
    ['<v.loud Alice>Watch out!', 'Watch out!'],
    ['<lang en-US>Color</lang> and <ruby>東京<rt>とうきょう</rt></ruby>', 'Color and 東京とうきょう'],
    ['<em>em</em> <strong>strong</strong> <span class="hi">span</span>', 'em strong span'],
    ['<i>Check x < 10 and y > 20 in List<String></i>', 'Check x < 10 and y > 20 in List<String>'],
  ];
  const parsed = M.parseSRT(srtOf(...cases.map(([raw]) => raw)));
  assert.deepEqual(parsed.map(s => s.text), cases.map(([, exp]) => exp));
});

await runCase('A4-9e: paired tags right after a letter are still stripped; lone generics stay', () => {
  const cases = [
    ['A<B>bold</B>', 'Abold'],
    ['Box<B> returns <b>bold</b>', 'Box<B> returns bold'],
    ['x<v and y> said <v Ann>hi</v>', 'x<v and y> said hi'],
    ['Hello<v Jane>world</v>', 'Helloworld'],
    ['x<i>y</i>z', 'xyz'],
    ['Use Box<B> and List<S> here.', 'Use Box<B> and List<S> here.'],
    ['if (a<v && b>c) go', 'if (a<v && b>c) go'],
    ['Then x<v and y>z holds.', 'Then x<v and y>z holds.'],
  ];
  const parsed = M.parseSRT(srtOf(...cases.map(([raw]) => raw)));
  assert.deepEqual(parsed.map(s => s.text), cases.map(([, exp]) => exp));
});

await runCase('A4-9d: splitBookChapters line counts match parseSRT', () => {
  // EPUB splitBookChapters with angle brackets AND standalone stripped tag line
  const chapters = M.splitBookChapters(
    {
      title: 'Algorithms',
      lang: 'en',
      chapters: [
        {
          title: 'Chapter 1',
          paragraphs: [
            'If x < 10 and y > 20, return List<String>.',
            '<Figure 1>',
            '<i></i>',
          ],
        },
      ],
    },
    'book-algo',
    250,
    { now: 1000 },
  );
  assert.equal(chapters.length, 1);
  const chSubs = M.parseSRT(chapters[0].subtitleText);
  assert.equal(chapters[0].totalSubtitles, chSubs.length, 'splitBookChapters totalSubtitles must match parseSRT length');
  assert.deepEqual(chSubs.map(s => s.text), [
    'If x < 10 and y > 20, return List<String>.',
    '<Figure 1>',
  ]);
});

if (failures.length > 0) {
  console.error(`test-article-text-fix: ${failures.length} failed:\n` + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log('test-article-text-fix: all passed');
