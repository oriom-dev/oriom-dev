import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postMarkdown, mdToHtml } from '../src/build/render.ts';
import { buildPages } from '../src/build/pages.ts';
import { documentBody, documentUrl, Feeds, isOurs, publicUrl, toPost } from '../src/server/feeds.ts';
import { AUTHOR_DID } from '../src/shared/standard.ts';
import { youtubeEmbed } from '../src/build/safe.ts';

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
  const mp = documentBody({ content: { $type: 'at.markpub.markdown', flavor: 'gfm', text: { $type: 'at.markpub.text', markdown: `![a](https://jisaku.dev/blog/img/${DID}/${CIDS})\n\n![b](https://cdn.bsky.app/img/feed_fullsize/plain/${DID}/${CIDS}@jpeg)\n\n![c](https://elsewhere.example/x.png)` }, images } }, DID)!;
  assert.equal(mp.markdown, 'gfm');
  assert.equal(mp.body, `![a](/blob/${DID}/${CIDS})\n\n![b](/blob/${DID}/${CIDS})\n\n![c](https://elsewhere.example/x.png)`);
  assert.deepEqual(mp.cids, [CIDS]);
  // an http(s) URL whose CID is not among the document's images stays as written
  const other = 'bafkreiaimjzcsxfdb4amnwklpazixnlzl5fykrc2gro3lu3yh23bk4zy34';
  assert.match(documentBody({ content: { $type: 'at.markpub.markdown', text: { markdown: `![x](https://a.example/${other})` }, images } }, DID)!.body, /https:\/\/a\.example/);
  assert.equal(documentBody({ content: { $type: 'dev.oriom.markdown', text: '# x' } }, DID)!.markdown, 'gfm');
  // plain text only when it is all there is; a format we cannot draw is not shown
  assert.deepEqual(documentBody({ textContent: 'plain' }, DID), { body: 'plain', cids: [] });
  assert.equal(documentBody({ content: { $type: 'other.format', text: '# x' }, textContent: 'plain' }, DID), null);
  assert.equal(documentBody({ description: 'only a summary', textContent: ' ' }, DID), null);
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

const OTHER = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const MD = { $type: 'at.markpub.markdown', text: { markdown: '# x' } };
const value = (over: Record<string, unknown> = {}) => ({ title: 'T', publishedAt: '2026-12-24T15:23:00.000Z', path: '/p', site: 'https://a.example', content: MD, ...over });
const uri = (did: string, rkey: string) => `at://${did}/site.standard.document/${rkey}`;
const me = { contributors: [{ did: 'did:plc:someoneelse' }, { did: AUTHOR_DID, role: 'editor' }] };

test('the rule: by the author or naming them, on any site, in a format we can draw', () => {
  assert.ok(isOurs(AUTHOR_DID, {}));
  assert.ok(isOurs(OTHER, me));
  for (const v of [{}, { contributors: [{ did: OTHER }] }, { contributors: AUTHOR_DID }, { contributors: [null] }]) assert.ok(!isOurs(OTHER, v));
  const repo = { did: OTHER, pds: 'https://pds.example', author: { name: 'O', did: OTHER } };
  const post = (over: Record<string, unknown>, site = 'https://a.example/') => toPost({ uri: uri(OTHER, 'r1'), value: value({ ...me, ...over }) }, site, repo);
  assert.deepEqual([post({})!.path, post({})!.external], ['/blog/a.example/r1', 'https://a.example/p']);
  assert.equal(post({ content: undefined, textContent: 'plain' })!.markdown, undefined);
  assert.equal(post({ contributors: [] }), null);
  assert.equal(post({ content: { $type: 'x.y' }, textContent: 'plain' }), null);
  assert.equal(post({ publishedAt: '"><b>x' }), null);
  assert.equal(post({}, 'javascript:alert(1)'), null);
  assert.equal(post({ bskyPostRef: { uri: 'at://x) [a](javascript:b)/c/d' } })!.bsky, undefined);
  // for this site, but in another account: the page here is the original
  assert.equal(post({}, 'https://oriom.dev')!.external, 'https://oriom.dev/blog/oriom.dev/r1');
});

test('the address on the other site, and which servers may be asked', () => {
  assert.equal(documentUrl('https://a.example/x/', 'p/q')!.href, 'https://a.example/x/p/q');
  assert.equal(documentUrl('https://a.example', undefined)!.href, 'https://a.example/');
  assert.equal(documentUrl('https://u:p@a.example', '/p'), null);
  assert.equal(documentUrl('nonsense', '/p'), null);
  assert.equal(publicUrl('https://pds.example').hostname, 'pds.example');
  for (const u of ['http://pds.example', 'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://a.svc.cluster.local', 'https://pds.example:8443', 'https://u@pds.example']) assert.throws(() => publicUrl(u), u);
});

test('a post from another site has a canonical link and a visible link to the original', () => {
  const p = toPost({ uri: uri(OTHER, 'r1'), value: value({ ...me, path: '/a(b)&c' }) }, 'https://a.example', { did: OTHER, pds: '', author: { name: '名前', did: OTHER } })!;
  const pg = buildPages([], [p])[p.path]!;
  assert.match(pg.head, /<link rel="canonical" href="https:\/\/a\.example\/a\(b\)&amp;c">/);
  assert.match(pg.head, /<meta property="og:url" content="https:\/\/a\.example\/a\(b\)&amp;c">/);
  assert.match(pg.body, /<p><a href="https:\/\/a\.example\/a%28b%29&amp;c" target="_blank" rel="noopener">元記事<\/a><\/p>/);
  assert.match(pg.md, /^\[元記事\]\(https:\/\/a\.example\/a%28b%29&c\)$/m);
  // for this site itself: canonical here, and no link to elsewhere
  const home = toPost({ uri: uri(OTHER, 'r1'), value: value(me) }, 'https://oriom.dev', { did: OTHER, pds: '', author: { name: 'O', did: OTHER } })!;
  const hp = buildPages([], [home])[home.path]!;
  assert.match(hp.head, /rel="canonical" href="https:\/\/oriom\.dev\/blog\/oriom\.dev\/r1"/);
  assert.doesNotMatch(hp.body, /元記事/);
});

test('titles, names and tags from other accounts stay text', () => {
  const x = '[x](javascript:alert(1)) <img src=x onerror=alert(1)>\n\n# *b*';
  const p = toPost({ uri: uri(OTHER, 'r1'), value: value({ ...me, title: x, tags: [x], content: undefined, textContent: `a\r\r${x}\r\n\r\n[y](javascript:alert(1))` }) }, 'https://a.example', { did: OTHER, pds: '', author: { name: x, did: OTHER } })!;
  const pages = buildPages([], [p]);
  for (const html of [pages[p.path]!.body, pages['/']!.body]) assert.doesNotMatch(html, /href="javascript|<img src=x|<em>b/);
  assert.match(pages[p.path]!.body, /<h1>\[x\]\(javascript:alert\(1\)\) &lt;img src=x onerror=alert\(1\)&gt; # \*b\*<\/h1>/);
});

test('documents are gathered from the author, the followed accounts and the index', async (t) => {
  const pub = `at://${DID}/site.standard.publication/p1`;
  const rec = (did: string, rkey: string, over: Record<string, unknown> = {}) => ({ uri: uri(did, rkey), value: value({ title: rkey, path: `/${rkey}`, ...over }) });
  const image = { content: { $type: 'at.markpub.markdown', text: { markdown: `![a](https://team.example/${CIDS})` }, images: [{ image: { ref: { $link: CIDS } } }] } };
  const others: Record<string, unknown> = {
    named: value({ ...me, title: 'named' }),
    liar: value({ title: 'liar' }), // the index says so, the record does not
    same: value({ ...me, title: 'same', site: pub }), // the address of the team's own post
  };
  const down = new Set<string>();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const u = new URL(input), q = (k: string) => u.searchParams.get(k);
    if (down.has(u.host)) return new Response('', { status: 502 });
    if (u.pathname.endsWith('resolveHandle')) return Response.json({ did: DID });
    if (u.pathname.endsWith('getProfile')) return Response.json({ handle: 'other.example', displayName: 'Other' });
    if (u.host === 'plc.directory') return Response.json({ service: [{ id: '#atproto_pds', serviceEndpoint: `https://${({ [AUTHOR_DID]: 'mine', [`${DID}`]: 'team' } as Record<string, string>)[u.pathname.slice(1)] ?? 'other'}.pds.example` }] });
    if (u.host === 'constellation.microcosm.blue') {
      assert.equal(q('subject'), AUTHOR_DID);
      assert.equal(q('source'), 'site.standard.document:contributors[].did');
      return Response.json({ records: ['named', 'liar', 'same', 'deleted'].map((rkey) => ({ did: OTHER, collection: 'site.standard.document', rkey })), cursor: null });
    }
    if (u.pathname.endsWith('getRecord')) {
      if (q('collection') === 'site.standard.publication') return q('rkey') === 'p1' ? Response.json({ value: { url: 'https://team.example' } }) : Response.json({ value: { url: 'https://oriom.dev' } });
      const v = others[q('rkey')!];
      return v ? Response.json({ value: v }) : Response.json({ error: 'RecordNotFound' }, { status: 400 });
    }
    if (q('repo') === DID) return Response.json({ records: [rec(DID, 'same', { site: pub, ...me }), rec(DID, 'not-ours', { site: pub })] });
    if (q('repo') === AUTHOR_DID) return Response.json({ records: [
      rec(AUTHOR_DID, 'by-me', { site: pub, ...image }),
      rec(AUTHOR_DID, 'loose', { site: 'https://loose.example' }), // no publication record
      rec(AUTHOR_DID, 'own-site', { site: `at://${AUTHOR_DID}/site.standard.publication/x` }), // own.ts's
      rec(AUTHOR_DID, 'unknown', { site: pub, content: { $type: 'x.y' } }),
    ] });
    return new Response('', { status: 404 });
  });
  const allow = () => 'allow' as const;
  const feeds = new Feeds([{ handle: 'team.example', name: 'Team' }]);
  const list = async () => (await feeds.refresh(new Set(), allow), feeds.shown(allow)).map((p) => [p.path, p.author.name]).sort();
  const all = [
    ['/blog/a.example/named', 'Other'],
    ['/blog/loose.example/loose', 'oriom'],
    ['/blog/team.example/by-me', 'oriom'],
    ['/blog/team.example/same', 'Team'], // not the other account's
  ];
  await feeds.refresh(new Set(), allow);
  const first = feeds.shown(allow);
  assert.deepEqual(first.map((p) => [p.path, p.author.name]).sort(), all);
  // the images come from the account that holds the document
  assert.deepEqual(first.find((p) => p.path.endsWith('by-me'))!.blobs, { did: AUTHOR_DID, pds: 'https://mine.pds.example', cids: [CIDS] });
  // whatever cannot be read keeps its last good state
  for (const h of ['constellation.microcosm.blue', 'other.pds.example', 'team.pds.example', 'mine.pds.example', 'plc.directory']) {
    down.add(h);
    assert.deepEqual(await list(), all, h);
    down.delete(h);
  }
  // only the allowed accounts are shown; the rest wait, except the blocked ones
  const none = () => undefined;
  const mine = all.filter(([, name]) => name === 'oriom');
  const names = (d: Parameters<typeof feeds.shown>[0]) => feeds.shown(d).map((p) => [p.path, p.author.name]).sort();
  assert.deepEqual(names(none), mine);
  assert.deepEqual(names((did) => (did === OTHER ? 'allow' : undefined)), [all[0], all[1], all[2], ['/blog/team.example/same', 'Other']]);
  assert.deepEqual(feeds.waiting(none).map((w) => [w.did, w.name, w.handle, w.posts.map((p) => p.title).sort()]), [[DID, 'Team', 'team.example', ['same']], [OTHER, 'Other', 'other.example', ['named', 'same']]]);
  assert.deepEqual(feeds.waiting((did) => (did === OTHER ? 'block' : 'allow')), []);
  // a blocked account is not even read, nor kept when its server is down
  await feeds.refresh(new Set(), (did) => (did === OTHER ? 'block' : undefined));
  assert.deepEqual(feeds.waiting(none).map((w) => w.did), [DID]);
  assert.deepEqual(names(allow), all.slice(1));
  await feeds.refresh(new Set(), none);
  assert.deepEqual(names(none), mine);
  delete others.named; // deleted: gone at the next read
  assert.deepEqual(await list(), all.slice(1));
});
