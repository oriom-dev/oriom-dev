// Posts from followed standard.site publications (e.g. Team JISAKU). A document is
// shown only when its publication proves the site link: the publication's URL serves
// its AT-URI at /.well-known/site.standard.publication (https://standard.site/docs/verification).
import { AUTHOR } from '../build/content.ts';
import { CID, resolveImages } from '../build/safe.ts';
import { AUTHOR_DID, DOCUMENT, PUBLICATION } from '../shared/standard.ts';
import type { Post } from '../shared/types.ts';

const UA = 'oriom.dev-feeds (+https://oriom.dev)';
const get = async (url: string) => {
  const r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15_000), redirect: 'follow' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
};

export async function resolve(handle: string): Promise<{ did: string; pds: string }> {
  const did = (await (await get(`https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`)).json()).did as string;
  return { did, pds: await pdsOf(did) };
}

export async function pdsOf(did: string): Promise<string> {
  const doc = await (await get(did.startsWith('did:web:') ? `https://${did.slice(8)}/.well-known/did.json` : `https://plc.directory/${did}`)).json();
  const pds = doc.service?.find((s: any) => s.id.endsWith('#atproto_pds'))?.serviceEndpoint;
  if (!pds) throw new Error(`${did}: no PDS`);
  return pds;
}

export async function listRecords(pds: string, did: string, collection: string): Promise<{ uri: string; value: any }[]> {
  const out: { uri: string; value: any }[] = [];
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const j = await (await get(`${pds}/xrpc/com.atproto.repo.listRecords?repo=${did}&collection=${collection}&limit=100${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).json();
    out.push(...j.records);
    if (!j.cursor || j.records.length < 100) break;
    cursor = j.cursor;
  }
  return out;
}

/** https://example.com/blog -> https://example.com/.well-known/site.standard.publication/blog */
export function wellKnownUrl(publicationUrl: string): string {
  const u = new URL(publicationUrl.replace(/\/+$/, ''));
  const rest = u.pathname.replace(/^\/+/, '');
  return `${u.origin}/.well-known/site.standard.publication${rest ? `/${rest}` : ''}`;
}

export async function verified(pubUri: string, url: string): Promise<boolean> {
  try {
    return (await (await get(wellKnownUrl(url))).text()).trim() === pubUri;
  } catch {
    return false;
  }
}

const day = (s: string) => (s ?? '').slice(0, 10);

/**
 * A document's body. Markdown when its `content` is one of the Markdown formats we know:
 * - at.markpub.markdown (https://markpub.at/): text.markdown, GFM (a single newline is
 *   no break); images as http(s) URLs, those ending in a CID of `images` served from here
 * - dev.jisaku.content.markdown: text, every newline a break; images as blob:<cid>
 * Otherwise textContent, plain text (standard.site's rule). Exported for the tests.
 */
export function documentBody(v: any, did: string): { body: string; markdown?: 'gfm' | 'breaks'; cids: string[] } {
  const c = v?.content;
  const md = c?.$type === 'at.markpub.markdown' && typeof c.text?.markdown === 'string' ? { text: c.text.markdown as string, markdown: 'gfm' as const }
    : c?.$type === 'dev.jisaku.content.markdown' && typeof c.text === 'string' ? { text: c.text as string, markdown: 'breaks' as const }
    : null;
  if (!md) return { body: String(v?.textContent ?? v?.description ?? ''), cids: [] };
  const listed = new Set<string>();
  for (const i of Array.isArray(c.images) ? c.images : []) {
    const cid = i?.image?.ref?.$link;
    if (typeof cid === 'string' && CID.test(cid)) listed.add(cid);
  }
  const r = resolveImages(md.text.slice(0, 200_000), did, listed);
  return { body: r.md, markdown: md.markdown, cids: [...r.cids] };
}

type Rec = { uri: string; value: any };
interface Repo { did: string; pds: string; author: Post['author'] }

/** One repository's documents in a followed site's verified publications (at-uri -> url). */
function followedPosts(handle: string, pubs: Map<string, string>, { did, pds, author }: Repo, docs: Rec[]): Post[] {
  const posts: Post[] = [];
  for (const r of docs) {
    const v = r.value;
    const base = pubs.get(v?.site);
    if (!base || typeof v.title !== 'string' || !v.publishedAt) continue;
    const rkey = r.uri.split('/').pop()!;
    if (!/^[a-zA-Z0-9._:~-]{1,512}$/.test(rkey)) continue;
    const doc = documentBody(v, did);
    posts.push({
      slug: `${handle}/${rkey}`,
      path: `/blog/${handle}/${rkey}`,
      title: v.title.slice(0, 500),
      date: day(v.publishedAt),
      updated: v.updatedAt ? day(v.updatedAt) : undefined,
      description: String(v.description ?? '').slice(0, 3000),
      tags: Array.isArray(v.tags) ? v.tags.filter((t: unknown) => typeof t === 'string').slice(0, 20) : [],
      body: doc.body,
      ...(doc.markdown ? { markdown: doc.markdown } : {}),
      ...(doc.cids.length ? { blobs: { did, pds, cids: doc.cids } } : {}),
      author,
      external: base + (typeof v.path === 'string' ? (v.path.startsWith('/') ? v.path : `/${v.path}`) : ''),
      atUri: r.uri,
      bsky: typeof v.bskyPostRef?.uri === 'string' && v.bskyPostRef.uri.startsWith('at://') ? { uri: v.bskyPostRef.uri, cid: String(v.bskyPostRef.cid ?? '') } : undefined,
    });
  }
  return posts;
}

/**
 * The followed sites' posts: the documents on the site's own account, and those the
 * author of this site wrote for it, which are on the author's account (a member signs in
 * with their own). No other account is read: anyone can name a publication in `site`.
 */
export async function fetchFollowed(follow: { handle: string; name: string }[]): Promise<Post[]> {
  const posts: Post[] = [];
  const warn = (what: string) => (e: unknown) => { console.warn(`feeds: ${what}: ${(e as Error).message}`); return null; };
  const mine = follow.length ? await (async () => {
    const pds = await pdsOf(AUTHOR_DID);
    return { repo: { did: AUTHOR_DID, pds, author: AUTHOR }, docs: await listRecords(pds, AUTHOR_DID, DOCUMENT) };
  })().catch(warn(AUTHOR.handle)) : null;
  for (const f of follow) {
    try {
      const { did, pds } = await resolve(f.handle);
      const pubs = new Map<string, string>(); // at-uri -> url, verified only
      for (const r of await listRecords(pds, did, PUBLICATION)) {
        if (typeof r.value?.url === 'string' && (await verified(r.uri, r.value.url))) pubs.set(r.uri, r.value.url.replace(/\/+$/, ''));
      }
      if (mine && did !== AUTHOR_DID) posts.push(...followedPosts(f.handle, pubs, mine.repo, mine.docs));
      posts.push(...followedPosts(f.handle, pubs, { did, pds, author: { name: f.name, handle: f.handle, did } }, await listRecords(pds, did, DOCUMENT)));
    } catch (e) {
      warn(f.handle)(e);
    }
  }
  return posts;
}
