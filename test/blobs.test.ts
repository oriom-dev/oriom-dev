import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Blobs, type Fetch } from '../src/server/blobs.ts';
import type { Post } from '../src/shared/types.ts';

const DID = 'did:plc:vjyoohr4yg3tqcs7pvlif2u5';
const CID = 'bafkreigqz7nlr3eecjykxiofrcvezxs6egw7xy4eonsjaj77hkysz6tobe';
const SVG = 'bafkreiaimjzcsxfdb4amnwklpazixnlzl5fykrc2gro3lu3yh23bk4zy34';
const post = (cids: string[]) => ({ blobs: { did: DID, pds: 'https://pds.example', cids } }) as unknown as Post;

function fake(): { fetch: Fetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      const svg = url.includes(SVG);
      return new Response(svg ? '<svg onload="alert(1)"/>' : new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': svg ? 'image/svg+xml' : 'image/png' } });
    },
  };
}

test('serves a current post\'s blob from its author\'s PDS, once, as an immutable image', async () => {
  const f = fake();
  const b = new Blobs(f.fetch);
  b.set([post([CID, SVG])]);
  const r = await b.respond(`/blob/${DID}/${CID}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.match(r.headers['cache-control']!, /immutable/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(r.headers['content-security-policy']!, /sandbox/);
  assert.equal((r.body as Buffer).length, 4);
  assert.equal(f.urls[0], `https://pds.example/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(DID)}&cid=${CID}`);
  await b.respond(`/blob/${DID}/${CID}`);
  assert.equal(f.urls.length, 1); // cached
});

test('refuses blobs no post uses, bad paths and non-raster types', async () => {
  const f = fake();
  const b = new Blobs(f.fetch);
  b.set([post([SVG])]);
  assert.equal((await b.respond(`/blob/${DID}/${CID}`)).status, 404);
  assert.equal((await b.respond(`/blob/did:plc:x/${CID}`)).status, 404);
  assert.equal((await b.respond(`/blob/${DID}/../../xrpc`)).status, 404);
  assert.equal((await b.respond(`/blob/${DID}/${SVG}`)).status, 415);
  b.set([]);
  assert.equal((await b.respond(`/blob/${DID}/${SVG}`)).status, 404);
});
