import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postMarkdown, mdToHtml } from '../src/build/render.ts';
import { documentBody, fetchFollowed, wellKnownUrl } from '../src/server/feeds.ts';
import { AUTHOR_DID } from '../src/shared/standard.ts';
import { youtubeEmbed } from '../src/build/safe.ts';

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
const ext = (body: string, markdown: 'gfm' | 'breaks' = 'gfm') => mdToHtml(postMarkdown({
  slug: 'x/y', path: '/blog/x/y', title: 'T', date: '2026-01-01', description: '', tags: [],
  body, markdown, author: { name: 'Team', did: DID }, external: 'https://example.com/blog/y',
}, 'html'));

test('Markdown from other sites keeps its structure, styled as .md', () => {
  const html = ext('## 見出し\n\n本文 **強調** と `code`\n\n- a\n- b\n\n1. one\n\n> 引用\n\n| A | B |\n|---|:-:|\n| 1 | 2 |\n\n```js\nconst a = 1;\n\nconst b = "<x>";\n```\n\n[相対](/other) [外](https://jphacks.com/)');
  assert.match(html, /<div class="md"><h2 id="見出し">見出し<\/h2>/);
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

test('headings get ids from their text, repeats numbered', () => {
  const html = ext('## Hack Day の 2 日間\n\n## 結果\n\n### 結果\n\n## C');
  assert.match(html, /<h2 id="hack-day-の-2-日間">/);
  assert.match(html, /<h2 id="結果">.*<h3 id="結果-2">/);
  assert.match(html, /<h2 id="c-2">/); // #c is the popup's
});

test('line breaks: GFM (at.markpub.markdown) joins lines, the old format breaks them', () => {
  assert.match(ext('一行目\n二行目'), /<p>一行目 二行目<\/p>/);
  assert.match(ext('一行目\n二行目', 'breaks'), /<p>一行目<br>二行目<\/p>/);
  assert.match(ext('一行目\\\n二行目'), /<p>一行目<br>二行目<\/p>/);
});

test('both Markdown formats and plain text are read from the document', () => {
  const images = [{ alt: 'a', image: { $type: 'blob', ref: { $link: CIDS }, mimeType: 'image/png', size: 1 } }];
  const old = documentBody({ content: { $type: 'dev.jisaku.content.markdown', text: `![a](blob:${CIDS} "cap")`, images }, textContent: 'x' }, DID);
  assert.deepEqual(old, { body: `![a](/blob/${DID}/${CIDS} "cap")`, markdown: 'breaks', cids: [CIDS] });
  const mp = documentBody({ content: { $type: 'at.markpub.markdown', flavor: 'gfm', text: { $type: 'at.markpub.text', markdown: `![a](https://jisaku.dev/blog/img/${DID}/${CIDS})\n\n![b](https://cdn.bsky.app/img/feed_fullsize/plain/${DID}/${CIDS}@jpeg)\n\n![c](https://elsewhere.example/x.png)` }, images } }, DID);
  assert.equal(mp.markdown, 'gfm');
  assert.equal(mp.body, `![a](/blob/${DID}/${CIDS})\n\n![b](/blob/${DID}/${CIDS})\n\n![c](https://elsewhere.example/x.png)`);
  assert.deepEqual(mp.cids, [CIDS]);
  // an http(s) URL whose CID is not among the document's images stays as written
  const other = 'bafkreiaimjzcsxfdb4amnwklpazixnlzl5fykrc2gro3lu3yh23bk4zy34';
  assert.match(documentBody({ content: { $type: 'at.markpub.markdown', text: { markdown: `![x](https://a.example/${other})` }, images } }, DID).body, /https:\/\/a\.example/);
  assert.deepEqual(documentBody({ content: { $type: 'other.format', text: '# x' }, textContent: 'plain' }, DID), { body: 'plain', cids: [] });
});

test('blob images are served from this site; a lone image is a figure with its caption', () => {
  const html = ext(`![図の説明](/blob/${DID}/${CIDS} "図1: キャプション")\n\n文中 ![x](/blob/${DID}/${CIDS}) です`);
  assert.match(html, new RegExp(`<figure><img src="/blob/${DID}/${CIDS}" alt="図の説明" loading="lazy" decoding="async"><figcaption>図1: キャプション</figcaption></figure>`));
  assert.match(html, /<p>文中 <img src="\/blob\/did:plc:[a-z2-7]+\/baf[a-z2-7]+" alt="x"/);
  // images from anywhere else are not loaded (the CSP would block them anyway): a link instead
  assert.match(ext('![外の画像](https://evil.example/a.png)'), /<a href="https:\/\/evil\.example\/a\.png"[^>]*>外の画像<\/a>/);
  assert.doesNotMatch(ext('![外の画像](https://evil.example/a.png)'), /<img/);
  // the .md version links the images absolutely
  assert.match(postMarkdown({ slug: 'x/y', path: '/blog/x/y', title: 'T', date: '2026-01-01', description: '', tags: [], body: `![a](/blob/${DID}/${CIDS})`, markdown: 'gfm', author: { name: 'Team', did: DID }, external: 'https://example.com/y' }, 'md'), new RegExp(`\\]\\(https://oriom\\.dev/blob/${DID}/`));
});

test('a YouTube link alone in a paragraph is a youtube-nocookie embed', () => {
  const html = ext('[デモ動画](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s)\n\nhttps://youtu.be/dQw4w9WgXcQ\n\n文中の [動画](https://youtu.be/dQw4w9WgXcQ)');
  assert.match(html, /<figure class="video"><iframe src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?start=90" title="デモ動画" loading="lazy" allow="[^"]+" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"><\/iframe><figcaption>デモ動画<\/figcaption><\/figure>/);
  assert.match(html, /<iframe src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ" title="YouTube"[^>]*><\/iframe><\/figure>/);
  assert.match(html, /文中の <a href="https:\/\/youtu\.be\/dQw4w9WgXcQ"/);
  assert.equal(youtubeEmbed('https://evil.example/watch?v=dQw4w9WgXcQ'), null);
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
  assert.equal(sanitize('<p onclick="x" class="y">a</p><svg onload=1><a href="javascript:x" title="t">b</a><img src="https://evil/x"><iframe src="https://evil.example/"></iframe>'), '<p>a</p><a title="t">b</a>');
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

test("a followed site's posts include those this site's author wrote for it on their own account", async (t) => {
  const team = `at://${DID}/site.standard.publication/p1`;
  const unproven = `at://${DID}/site.standard.publication/p2`;
  const rec = (did: string, rkey: string, value: Record<string, unknown>) => ({ uri: `at://${did}/site.standard.document/${rkey}`, value: { title: rkey, publishedAt: '2026-12-24T15:23:00.000Z', path: `/blog/${rkey}`, ...value } });
  const image = { content: { $type: 'at.markpub.markdown', text: { markdown: `![a](https://team.example/${CIDS})` }, images: [{ image: { ref: { $link: CIDS } } }] } };
  let authorDown = false;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const u = new URL(input);
    const repo = u.searchParams.get('repo'), collection = u.searchParams.get('collection');
    if (u.pathname.endsWith('resolveHandle')) return Response.json({ did: DID });
    if (u.host === 'plc.directory') return Response.json({ service: [{ id: '#atproto_pds', serviceEndpoint: `https://${u.pathname.endsWith(AUTHOR_DID) ? 'mine' : 'team'}.pds.example` }] });
    if (u.href === 'https://team.example/.well-known/site.standard.publication') return new Response(team);
    if (u.host === 'mine.pds.example' && authorDown) return new Response('', { status: 502 });
    if (repo === DID && collection === 'site.standard.publication') return Response.json({ records: [{ uri: team, value: { url: 'https://team.example' } }, { uri: unproven, value: { url: 'https://unproven.example' } }] });
    if (repo === DID) return Response.json({ records: [rec(DID, 'by-team', { site: team })] });
    if (repo === AUTHOR_DID && collection === 'site.standard.document') return Response.json({ records: [
      rec(AUTHOR_DID, 'by-me', { site: team, ...image }),
      rec(AUTHOR_DID, 'own-site', { site: `at://${AUTHOR_DID}/site.standard.publication/x` }), // own.ts's
      rec(AUTHOR_DID, 'not-proven', { site: unproven }),
    ] });
    return new Response('', { status: 404 });
  });
  const posts = await fetchFollowed([{ handle: 'team.example', name: 'Team' }]);
  assert.deepEqual(posts.map((p) => [p.path, p.author.did, p.external]), [
    ['/blog/team.example/by-me', AUTHOR_DID, 'https://team.example/blog/by-me'],
    ['/blog/team.example/by-team', DID, 'https://team.example/blog/by-team'],
  ]);
  // the images come from the account that holds the document
  assert.deepEqual(posts[0]!.blobs, { did: AUTHOR_DID, pds: 'https://mine.pds.example', cids: [CIDS] });
  authorDown = true; // one account's failure keeps the other's posts
  assert.deepEqual((await fetchFollowed([{ handle: 'team.example', name: 'Team' }])).map((p) => p.slug), ['team.example/by-team']);
});
