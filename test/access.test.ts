import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Access, s3Object, type Store } from '../src/server/access.ts';

const A = { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', name: 'A', handle: 'a.example' };
const B = { did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb', name: 'B', handle: '' };

function memory() {
  const m = { text: null as string | null, down: false };
  const store: Store = {
    async read() { if (m.down) throw new Error('down'); return m.text; },
    async write(t) { if (m.down) throw new Error('down'); m.text = t; },
  };
  return { m, store };
}

test('a decision is kept in the store, can be changed, and can be taken back', async () => {
  const { m, store } = memory();
  const a = new Access(store);
  await a.load();
  assert.equal(a.of(A.did), undefined);
  await Promise.all([a.decide(A, 'allow'), a.decide(B, 'block')]); // neither is lost
  const other = new Access(store); // another Pod, on another node
  assert.equal(other.of(A.did), undefined); // not read yet: nobody is allowed
  await other.load();
  assert.deepEqual([other.of(A.did), other.of(B.did)], ['allow', 'block']);
  await other.decide(B, 'allow');
  await other.decide(A, null);
  await a.load();
  assert.deepEqual([a.of(A.did), a.of(B.did)], [undefined, 'allow']);
  assert.deepEqual(JSON.parse(m.text!).accounts.map((e: { did: string }) => e.did), [B.did]);
});

test('what cannot be written does not count, and an unreadable record is not overwritten', async () => {
  const { m, store } = memory();
  const a = new Access(store);
  await a.decide(A, 'allow');
  m.down = true;
  await assert.rejects(a.decide(B, 'allow'));
  await assert.rejects(a.load());
  assert.deepEqual([a.of(A.did), a.of(B.did)], ['allow', undefined]);
  m.down = false;
  for (const bad of ['', '{}', '{"accounts":[{"did":"x","standing":"allow"}]}', '{"accounts":[{"did":"did:plc:aaaaaaaaaaaaaaaaaaaaaaaa","standing":"yes"}]}']) {
    m.text = bad;
    await assert.rejects(a.decide(B, 'allow'), bad);
    assert.equal(m.text, bad);
    const fresh = new Access(store);
    await assert.rejects(fresh.load());
    assert.equal(fresh.of(A.did), undefined);
  }
});

test('the S3 object: signed requests; only a missing key is an empty record', async () => {
  let object: string | null = null, code = 'NoSuchKey', auth = '';
  const srv = http.createServer(async (req, res) => {
    auth = String(req.headers.authorization);
    assert.equal(req.url, '/oriom-dev/access/accounts.json');
    let body = '';
    for await (const c of req) body += c;
    if (req.method === 'PUT') { object = body; res.end(); return; }
    if (object === null) { res.writeHead(404).end(`<Error><Code>${code}</Code></Error>`); return; }
    res.end(object);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const s = s3Object({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/oriom-dev/access/accounts.json`, region: 'garage', accessKeyId: 'GKtest', secretAccessKey: 'secret' });
    assert.equal(await s.read(), null);
    assert.match(auth, /^AWS4-HMAC-SHA256 Credential=GKtest\/\d{8}\/garage\/s3\/aws4_request, /);
    code = 'NoSuchBucket';
    await assert.rejects(s.read(), /HTTP 404/);
    await s.write('{"accounts":[]}');
    assert.equal(await s.read(), '{"accounts":[]}');
  } finally { srv.close(); }
});
