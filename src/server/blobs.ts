// /blob/<did>/<cid>: the images of followed sites' posts, fetched from the author's PDS
// (com.atproto.sync.getBlob) and served from this origin, so the page's CSP keeps
// img-src 'self' whatever domain the other site links its images from. Only blobs
// that a current post uses are served, only raster images, and only up to a size.
import { parseBlobPath } from '../build/safe.ts';
import type { Post } from '../shared/types.ts';

const UA = 'oriom.dev-feeds (+https://oriom.dev)';
const TYPES = /^image\/(png|jpeg|gif|webp|avif)$/; // never SVG: it can carry script
export const MAX_BLOB = 8 * 1024 * 1024;
const CACHE_BYTES = 24 * 1024 * 1024;

export interface BlobReply { status: number; headers: Record<string, string>; body: string | Buffer }

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'strict-origin-when-cross-origin',
};
const fail = (status: number, text: string): BlobReply =>
  ({ status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...HEADERS }, body: `${text}\n` });

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class Blobs {
  private pds = new Map<string, string>(); // `${did}/${cid}` -> the author's PDS
  private cache = new Map<string, { type: string; body: Buffer }>(); // insertion order = LRU
  private bytes = 0;
  private pending = new Map<string, Promise<{ type: string; body: Buffer } | number>>();
  private fetcher: Fetch;

  constructor(fetcher: Fetch = fetch) { this.fetcher = fetcher; }

  /** The blobs the current posts use (after each refresh). */
  set(posts: Post[]): void {
    const next = new Map<string, string>();
    for (const p of posts) for (const cid of p.blobs?.cids ?? []) next.set(`${p.blobs!.did}/${cid}`, p.blobs!.pds);
    this.pds = next;
  }

  async respond(pathname: string): Promise<BlobReply> {
    const ref = parseBlobPath(pathname);
    const key = ref && `${ref.did}/${ref.cid}`;
    const pds = key && this.pds.get(key);
    if (!ref || !key || !pds) return fail(404, 'not found');
    let got = this.cache.get(key);
    if (got) { this.cache.delete(key); this.cache.set(key, got); } // most recent last
    else {
      let p = this.pending.get(key);
      if (!p) {
        p = this.load(pds, ref.did, ref.cid).finally(() => this.pending.delete(key));
        this.pending.set(key, p);
      }
      const r = await p;
      if (typeof r === 'number') return fail(r, 'unavailable');
      got = r;
      this.keep(key, r);
    }
    return {
      status: 200,
      // a CID names its bytes: they never change
      headers: { 'content-type': got.type, 'cache-control': 'public, max-age=31536000, immutable', ...HEADERS },
      body: got.body,
    };
  }

  private keep(key: string, v: { type: string; body: Buffer }): void {
    if (this.cache.has(key) || v.body.length > CACHE_BYTES / 4) return;
    this.cache.set(key, v);
    this.bytes += v.body.length;
    for (const [k, old] of this.cache) {
      if (this.bytes <= CACHE_BYTES) break;
      this.cache.delete(k);
      this.bytes -= old.body.length;
    }
  }

  private async load(pds: string, did: string, cid: string): Promise<{ type: string; body: Buffer } | number> {
    try {
      const u = new URL('/xrpc/com.atproto.sync.getBlob', pds);
      u.searchParams.set('did', did);
      u.searchParams.set('cid', cid);
      const r = await this.fetcher(u.href, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000), redirect: 'follow' });
      if (!r.ok || !r.body) return r.status === 404 ? 404 : 502;
      const type = (r.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (!TYPES.test(type)) return 415;
      if (Number(r.headers.get('content-length') ?? 0) > MAX_BLOB) return 413;
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
        n += c.length;
        if (n > MAX_BLOB) return 413;
        chunks.push(Buffer.from(c));
      }
      return { type, body: Buffer.concat(chunks) };
    } catch (e) {
      console.warn(`blob ${did}/${cid}: ${(e as Error).message}`);
      return 502;
    }
  }
}
