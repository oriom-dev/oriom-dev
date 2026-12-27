// standard.site documents of other sites that oriom.dev also shows. A document is shown
// when both hold, whatever site it was published on:
//   - it is in the author's repository, or its `contributors` name the author
//     (site.standard.document#contributor, https://standard.site/docs/lexicons/document/);
//   - its `content` is a format we can draw, or it has only `textContent`.
// Another account's is shown only once the owner has allowed that account (access.ts).
// The author's documents for this site's own publication are own.ts's.
import { AUTHOR } from '../build/content.ts';
import { CID, DID, resolveImages } from '../build/safe.ts';
import { AUTHOR_DID, DOCUMENT, MARKDOWN, ORIGIN, PUBLICATION } from '../shared/standard.ts';
import type { Post } from '../shared/types.ts';
import type { Standing } from './access.ts';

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

const day = (s: string) => (s ?? '').slice(0, 10);

/**
 * A document's body, or null when there is nothing we can show. Markdown when `content` is
 * one of the Markdown formats we know:
 * - at.markpub.markdown (https://markpub.at/): text.markdown, GFM (a single newline is
 *   no break); images as http(s) URLs, those ending in a CID of `images` served from here
 * - dev.oriom.markdown: this site's own, GFM
 * - dev.jisaku.content.markdown: text, every newline a break; images as blob:<cid>
 * `textContent` (plain text) only when there is no `content`: beside a format we do not
 * know it is a lossy copy, and the original is on the other site.
 */
export function documentBody(v: any, did: string): { body: string; markdown?: 'gfm' | 'breaks'; cids: string[] } | null {
  const c = v?.content;
  if (c === undefined || c === null) {
    const text = v?.textContent;
    return typeof text === 'string' && text.trim() ? { body: text.slice(0, 200_000), cids: [] } : null;
  }
  const md = c.$type === 'at.markpub.markdown' && typeof c.text?.markdown === 'string' ? { text: c.text.markdown as string, markdown: 'gfm' as const }
    : c.$type === MARKDOWN && typeof c.text === 'string' ? { text: c.text as string, markdown: 'gfm' as const }
    : c.$type === 'dev.jisaku.content.markdown' && typeof c.text === 'string' ? { text: c.text as string, markdown: 'breaks' as const }
    : null;
  if (!md) return null;
  const listed = new Set<string>();
  for (const i of Array.isArray(c.images) ? c.images : []) {
    const cid = i?.image?.ref?.$link;
    if (typeof cid === 'string' && CID.test(cid)) listed.add(cid);
  }
  const r = resolveImages(md.text.slice(0, 200_000), did, listed);
  return { body: r.md, markdown: md.markdown, cids: [...r.cids] };
}

export interface Rec { uri: string; value: any }
export interface Repo { did: string; pds: string; author: Post['author'] }

const RKEY = /^[a-zA-Z0-9._:~-]{1,512}$/;
const BSKY = /^at:\/\/did:[a-z]+:[a-zA-Z0-9._%:-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._:~-]+$/;
/** Anyone may have written it: one line of text, of a bounded length. */
const line = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, max) : '');

/** By the author, or naming them as a contributor. */
export const isOurs = (did: string, v: any): boolean =>
  did === AUTHOR_DID || (Array.isArray(v?.contributors) && v.contributors.some((c: any) => c?.did === AUTHOR_DID));

/** The document's address on its own site: the site's URL and `path`; null unless http(s). */
export function documentUrl(site: string, path: unknown): URL | null {
  try {
    const base = new URL(site);
    if ((base.protocol !== 'https:' && base.protocol !== 'http:') || base.username || base.password) return null;
    const p = typeof path === 'string' && path ? `/${path.replace(/^\/+/, '')}` : '';
    return new URL(`${site.replace(/\/+$/, '')}${p}`);
  } catch {
    return null;
  }
}

/** A document -> the page here, or null when it does not qualify. `site` is its publication's URL. */
export function toPost(r: Rec, site: string, { did, pds, author }: Repo): Post | null {
  const v = r.value;
  const rkey = r.uri.split('/').pop()!;
  const url = documentUrl(site, v?.path);
  const title = line(v?.title, 500);
  if (!url || !title || !RKEY.test(rkey) || !/^\d{4}-\d\d-\d\dT/.test(String(v.publishedAt)) || !isOurs(did, v)) return null;
  const doc = documentBody(v, did);
  if (!doc) return null;
  const slug = `${url.hostname}/${rkey}`;
  const path = `/blog/${slug}`;
  const updated = day(String(v.updatedAt ?? ''));
  return {
    slug,
    path,
    title,
    date: day(v.publishedAt),
    updated: /^\d{4}-\d\d-\d\d$/.test(updated) ? updated : undefined,
    description: line(v.description, 3000),
    tags: Array.isArray(v.tags) ? v.tags.map((t: unknown) => line(t, 128)).filter(Boolean).slice(0, 20) : [],
    body: doc.body,
    ...(doc.markdown ? { markdown: doc.markdown } : {}),
    ...(doc.cids.length ? { blobs: { did, pds, cids: doc.cids } } : {}),
    author: { ...author, name: line(author.name, 100) },
    // somebody else's document for this site has no other page: this one is the original
    external: url.origin === ORIGIN ? ORIGIN + path : url.href,
    atUri: r.uri,
    bsky: BSKY.test(String(v.bskyPostRef?.uri)) ? { uri: v.bskyPostRef.uri, cid: String(v.bskyPostRef.cid ?? '') } : undefined,
  };
}

/** Requests to servers other accounts choose: https, a public name, a bounded answer. */
export function publicUrl(raw: string): URL {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(u.hostname) || /\.(local|internal|localhost|cluster)$/.test(u.hostname)) throw new Error('not a public https URL');
  return u;
}

class NotFound extends Error {}
async function getJson(url: URL, max = 2_000_000): Promise<any> {
  const r = await fetch(url.href, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!r.ok) {
    const text = r.status === 400 || r.status === 404 ? await r.text() : '';
    throw r.status === 404 || text.includes('RecordNotFound') ? new NotFound('no such record') : new Error(`${url.host}: HTTP ${r.status}`);
  }
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
    if ((n += c.length) > max) throw new Error(`${url.host}: too large`);
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const AT = /^at:\/\/([^/]+)\/([a-zA-Z0-9.]+)\/([a-zA-Z0-9._:~-]{1,512})$/;

/** The index of links between records (no PDS knows who names it): https://constellation.microcosm.blue/ */
const INDEX = 'https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinks';
const MAX_CONTRIBUTED = 200;
const MAX_PAGES = 20;
/** Of an account nobody has decided about: enough to decide, too few to crowd out the others. */
const MAX_WAITING = 5;

export type Decision = (did: string) => Standing | undefined;
/** An account without a decision, and its documents that would be shown. */
export interface Waiting { did: string; name: string; handle: string; posts: { title: string; url: string }[] }
const accountOf = (atUri: string) => AT.exec(atUri)?.[1] ?? '';

/** The documents of any account (but the blocked ones) that name the author as a contributor. */
async function contributed(decision: Decision): Promise<string[]> {
  const count = new Map<string, number>();
  const uris: string[] = [];
  let cursor = '', pages = 0;
  do {
    const u = new URL(INDEX);
    u.search = String(new URLSearchParams({ subject: AUTHOR_DID, source: `${DOCUMENT}:contributors[].did`, limit: '100', ...(cursor ? { cursor } : {}) }));
    const j = await getJson(u);
    for (const r of j.records) {
      if (!DID.test(r?.did) || !RKEY.test(r?.rkey) || decision(r.did) === 'block') continue;
      const n = (count.get(r.did) ?? 0) + 1;
      count.set(r.did, n);
      if (n <= MAX_WAITING || decision(r.did) === 'allow' || r.did === AUTHOR_DID) uris.push(`at://${r.did}/${DOCUMENT}/${r.rkey}`);
    }
    cursor = typeof j.cursor === 'string' ? j.cursor : '';
  } while (cursor && ++pages < MAX_PAGES && uris.length < MAX_CONTRIBUTED);
  return uris.slice(0, MAX_CONTRIBUTED);
}

/**
 * The documents to show from other sites. Candidates come from the author's repository, the
 * accounts of `follow` (read directly, so they do not depend on the index) and the index;
 * the same rule decides about all of them. What cannot be read now keeps its last good state.
 * All that qualify are kept; `shown` and `waiting` divide them by the owner's decisions.
 */
export class Feeds {
  private last = new Map<string, Post>(); // at-uri -> post
  private index: string[] = [];
  private follow: { handle: string; name: string }[];

  constructor(follow: { handle: string; name: string }[]) { this.follow = follow; }

  async refresh(own: Set<string>, decision: Decision): Promise<void> {
    const warn = (what: string, e: unknown) => console.warn(`feeds: ${what}: ${(e as Error).message}`);
    const once = <T>(f: (k: string) => Promise<T>) => {
      const m = new Map<string, Promise<T>>();
      return (k: string) => { let p = m.get(k); if (!p) m.set(k, (p = f(k))); return p; };
    };
    const getRecord = once(async (uri: string): Promise<Rec> => {
      const [, did, collection, rkey] = AT.exec(uri) ?? [];
      if (!did || !DID.test(did)) throw new Error('not a record');
      const u = publicUrl(new URL('/xrpc/com.atproto.repo.getRecord', await pdsFor(did)).href);
      u.search = String(new URLSearchParams({ repo: did, collection: collection!, rkey: rkey! }));
      return { uri, value: (await getJson(u)).value };
    });
    const pdsFor = once(async (did: string) => {
      const doc = await getJson(publicUrl(did.startsWith('did:web:') ? `https://${did.slice(8)}/.well-known/did.json` : `https://plc.directory/${did}`));
      return publicUrl(String(doc.service?.find((s: any) => String(s?.id).endsWith('#atproto_pds'))?.serviceEndpoint)).origin;
    });
    const siteOf = async (site: unknown): Promise<string> => {
      if (typeof site !== 'string') return '';
      if (!site.startsWith('at://')) return site;
      return AT.exec(site)?.[2] === PUBLICATION ? String((await getRecord(site)).value?.url ?? '') : '';
    };
    const authorOf = once(async (did: string): Promise<Post['author']> => {
      try {
        const u = new URL('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile');
        u.searchParams.set('actor', did);
        const p = await getJson(u);
        const handle = line(p.handle, 253);
        return { name: line(p.displayName, 100) || handle || did, handle, did };
      } catch { return { name: did, did }; }
    });

    const next = new Map<string, Post>();
    const keep = (uri: string) => { const p = this.last.get(uri); if (p) next.set(uri, p); };
    const gone = new Set<string>();
    const consider = async (r: Rec, repo: () => Promise<Repo>) => {
      const did = accountOf(r.uri);
      if (own.has(r.uri) || next.has(r.uri) || (did !== AUTHOR_DID && decision(did) === 'block')) return;
      try {
        if (!isOurs(did, r.value) || !documentBody(r.value, did)) { gone.add(r.uri); return; }
        const site = await siteOf(r.value.site);
        // the author's for this very site: own.ts decides about those
        if (did === AUTHOR_DID && documentUrl(site, '')?.origin === ORIGIN) return;
        const post = toPost(r, site, await repo());
        if (post) next.set(r.uri, post); else gone.add(r.uri);
      } catch (e) {
        if (e instanceof NotFound) gone.add(r.uri); // its publication is gone: no address
        else { warn(r.uri, e); keep(r.uri); }
      }
    };
    /** Every document of an account; when it cannot be read, what we had of it. */
    const account = async (who: string, find: () => Promise<{ did: string; pds: string }>, author: (did: string) => Post['author'], knownDid?: string) => {
      try {
        const { did, pds } = await find();
        for (const r of await listRecords(pds, did, DOCUMENT)) await consider(r, async () => ({ did, pds, author: author(did) }));
      } catch (e) {
        warn(who, e);
        for (const [uri, p] of this.last) if (knownDid ? p.author.did === knownDid : p.author.handle === who) next.set(uri, p);
      }
    };

    await account(AUTHOR.handle, async () => ({ did: AUTHOR_DID, pds: await pdsOf(AUTHOR_DID) }), () => AUTHOR, AUTHOR_DID);
    for (const f of this.follow) await account(f.handle, () => resolve(f.handle), (did) => ({ name: f.name, handle: f.handle, did }));
    try { this.index = await contributed(decision); } catch (e) { warn('index', e); }
    const queue = this.index.filter((uri) => !next.has(uri) && !gone.has(uri) && !own.has(uri) && (accountOf(uri) === AUTHOR_DID || decision(accountOf(uri)) !== 'block'));
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let uri = queue.shift(); uri; uri = queue.shift()) {
        const did = AT.exec(uri)![1]!;
        try { await consider(await getRecord(uri), async () => ({ did, pds: await pdsFor(did), author: await authorOf(did) })); } catch (e) {
          if (!(e instanceof NotFound)) { warn(uri, e); keep(uri); }
        }
      }
    }));
    this.last = next;
  }

  /** The author's, and those of the accounts allowed: the one place that decides what is public. */
  shown(decision: Decision): Post[] {
    // one page per address: `own` and the first source win (another account may pick the same rkey)
    const paths = new Set<string>();
    return [...this.last].filter(([uri]) => accountOf(uri) === AUTHOR_DID || decision(accountOf(uri)) === 'allow')
      .map(([, p]) => p).filter((p) => !paths.has(p.path) && paths.add(p.path));
  }

  /** The accounts to decide about. */
  waiting(decision: Decision): Waiting[] {
    const by = new Map<string, Waiting>();
    for (const [uri, p] of this.last) {
      const did = accountOf(uri);
      if (did === AUTHOR_DID || decision(did)) continue;
      const w = by.get(did) ?? { did, name: p.author.name, handle: p.author.handle ?? '', posts: [] };
      if (w.posts.length < MAX_WAITING) w.posts.push({ title: p.title, url: p.external! });
      by.set(did, w);
    }
    return [...by.values()];
  }
}
