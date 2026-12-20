import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postMarkdown, mdToHtml } from '../src/build/render.ts';
import { wellKnownUrl } from '../src/server/feeds.ts';

test('well-known URL for root and sub-path publications', () => {
  assert.equal(wellKnownUrl('https://oriom.dev'), 'https://oriom.dev/.well-known/site.standard.publication');
  assert.equal(wellKnownUrl('https://mochott.site/jisaku.dev/'), 'https://mochott.site/.well-known/site.standard.publication/jisaku.dev');
});

test('text from other sites cannot inject markup', () => {
  const html = mdToHtml(postMarkdown({
    slug: 'x/y', path: '/blog/x/y', title: '<img src=x onerror=alert(1)>', date: '2026-01-01', description: '',
    tags: ['<b>'], body: '<script>alert(1)</script>\n\n[link](javascript:alert(1)) **bold**',
    author: { name: 'Team', did: 'did:plc:other' }, external: 'https://example.com/y',
  }, 'html'));
  assert.doesNotMatch(html, /<script|<img|<b>|href="javascript/);
  assert.match(html, /&lt;script&gt;/);
});

const DID = 'did:plc:vjyoohr4yg3tqcs7pvlif2u5';
const CIDS = 'bafkreigqz7nlr3eecjykxiofrcvezxs6egw7xy4eonsjaj77hkysz6tobe';
const ext = (body: string) => mdToHtml(postMarkdown({
  slug: 'x/y', path: '/blog/x/y', title: 'T', date: '2026-01-01', description: '', tags: [],
  body, markdown: true, author: { name: 'Team', did: DID }, external: 'https://example.com/blog/y',
}, 'html'));

test('Markdown from other sites keeps its structure, styled as .md', () => {
  const html = ext('## 見出し\n\n本文 **強調** と `code`\n\n- a\n- b\n\n1. one\n\n> 引用\n\n| A | B |\n|---|:-:|\n| 1 | 2 |\n\n```js\nconst a = 1;\n\nconst b = "<x>";\n```\n\n[相対](/other) [外](https://jphacks.com/)');
  assert.match(html, /<div class="md"><h2>見出し<\/h2>/);
  assert.match(html, /<strong>強調<\/strong>/);
  assert.match(html, /<ul><li>a<\/li>/);
  assert.match(html, /<ol><li>one<\/li><\/ol>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<th align="center">B<\/th>/);
  // the code block, blank line included, stays inside one <pre> (not parsed a second time)
  assert.match(html, /<pre><code class="language-js">const a = 1;&#10;&#10;const b = &quot;&lt;x&gt;&quot;;/);
  assert.match(html, /<a href="https:\/\/example\.com\/other"/);
  assert.match(html, /<a href="https:\/\/jphacks\.com\/" target="_blank" rel="noopener">外<\/a>/);
});

test('blob: images become CDN images; a lone image is a figure with its caption', async () => {
  const { resolveBlobs } = await import('../src/build/safe.ts');
  const md = resolveBlobs(`![図の説明](blob:${CIDS} "図1: キャプション")\n\n文中 ![x](blob:${CIDS}) です`, DID);
  assert.match(md, new RegExp(`https://cdn\.bsky\.app/img/feed_fullsize/plain/${DID}/${CIDS}@webp`));
  const html = ext(md);
  assert.match(html, /<figure><img src="https:\/\/cdn\.bsky\.app\/img\/feed_fullsize\/plain\/did:plc:[a-z0-9]+\/baf[a-z2-7]+@webp" alt="図の説明" loading="lazy" decoding="async"><figcaption>図1: キャプション<\/figcaption><\/figure>/);
  assert.match(html, /<p>文中 <img src="https:\/\/cdn\.bsky\.app\/[^"]+" alt="x"/);
  // images from anywhere else are not loaded (the CSP would block them anyway): a link instead
  assert.match(ext('![外の画像](https://evil.example/a.png)'), /<a href="https:\/\/evil\.example\/a\.png"[^>]*>外の画像<\/a>/);
  assert.doesNotMatch(ext('![外の画像](https://evil.example/a.png)'), /<img/);
});

test('Markdown from other sites cannot run anything', () => {
  const html = ext([
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    'inline <b onclick="alert(1)">b</b> <iframe src="https://evil.example"></iframe>',
    '[js](javascript:alert(1)) [js2](JaVaScRiPt&#58;alert(1)) [js3](java\tscript:alert(1)) [data](data:text/html,<script>alert(1)</script>)',
    '<https://ok.example/?a=1&b=2>',
    '![x" onerror="alert(1)](https://cdn.bsky.app/img/x" onerror="alert(1))',
    '<style>body{display:none}</style>',
  ].join('\n\n'));
  // only escaped text is left of every attempt: no such tag, attribute or URL in any tag
  assert.doesNotMatch(html, /<(script|iframe|style|b)[\s>]|<img src="?x|<[^>]*\son[a-z]+=|<[^>]*(href|src)="(javascript|data|java\s)/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<a href="https:\/\/ok\.example\/\?a=1&amp;b=2"/);
});

test('sanitize() rebuilds tags from an allowlist', async () => {
  const { sanitize } = await import('../src/build/safe.ts');
  assert.equal(sanitize('<p onclick="x" class="y">a</p><svg onload=1><a href="javascript:x" title="t">b</a><img src="https://evil/x">'), '<p>a</p><a title="t">b</a>');
  assert.equal(sanitize('<a href=" &#x6A;avascript:x">c</a><a href="https://a.example/">d</a>'), '<a>c</a><a href="https://a.example/">d</a>');
  assert.equal(sanitize('<p>1 < 2</p>'), '<p>1 &lt; 2</p>');
});

test('plain text from other sites stays plain when the document has no Markdown', () => {
  const html = mdToHtml(postMarkdown({
    slug: 'x/y', path: '/blog/x/y', title: 'T', date: '2026-01-01', description: '', tags: [],
    body: '## not a heading', author: { name: 'Team', did: DID }, external: 'https://example.com/y',
  }, 'html'));
  assert.doesNotMatch(html, /<h2>not/);
});
