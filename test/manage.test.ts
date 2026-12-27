import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, verify, createPublicKey } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Access } from '../src/server/access.ts';
import { Manage, type ManageReply, type ManageRequest } from '../src/server/manage.ts';
import type { Waiting } from '../src/server/feeds.ts';

const ORIGIN = 'https://oriom.dev';
const OWNER = '11111111-2222-4333-8444-555555555555';
const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

// A provider with one confidential client: PKCE, client_secret_basic and DPoP are required.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const provider = { issuer: '', sub: OWNER, claims: {} as Record<string, unknown>, badKey: false, tokenType: 'DPoP', asked: 0, codes: new Map<string, URLSearchParams>() };
const srv = http.createServer(async (req, res) => {
  const json = (v: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
  if (req.url === '/.well-known/openid-configuration') {
    return json({ issuer: provider.issuer, authorization_endpoint: `${provider.issuer}/auth`, token_endpoint: `${provider.issuer}/token`, jwks_uri: `${provider.issuer}/jwks`,
      id_token_signing_alg_values_supported: ['ES256'], code_challenge_methods_supported: ['S256'], dpop_signing_alg_values_supported: ['ES256'], response_types_supported: ['code'], subject_types_supported: ['public'] });
  }
  if (req.url === '/jwks') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'ES256', use: 'sig' }] });
  if (req.url !== '/token') return json({}, 404);
  provider.asked++;
  let body = '';
  for await (const c of req) body += c;
  const form = new URLSearchParams(body), asked = provider.codes.get(form.get('code') ?? '');
  provider.codes.delete(form.get('code') ?? '');
  const [h, p, s] = String(req.headers.dpop).split('.') as [string, string, string];
  const head = JSON.parse(Buffer.from(h, 'base64url').toString()), proof = JSON.parse(Buffer.from(p, 'base64url').toString());
  const ok = asked && req.headers.authorization === `Basic ${Buffer.from('portfolio:s3cret').toString('base64')}`
    && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === asked.get('code_challenge')
    && form.get('redirect_uri') === asked.get('redirect_uri')
    && head.typ === 'dpop+jwt' && !('d' in head.jwk) && proof.htm === 'POST' && proof.htu === `${provider.issuer}/token`
    && verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: head.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
  if (!ok) return json({ error: 'invalid_grant' }, 400);
  const at = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: 'ES256', kid: 'k' })}.${b64({ iss: provider.issuer, sub: provider.sub, aud: 'portfolio', iat: at, exp: at + 60, auth_time: at, nonce: asked.get('nonce'), ...provider.claims })}`;
  const key = provider.badKey ? generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey : privateKey;
  json({ access_token: 'at', token_type: provider.tokenType, expires_in: 60, id_token: `${data}.${sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}` });
});
before(async () => {
  srv.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  provider.issuer = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
after(() => srv.close());

function setup() {
  Object.assign(provider, { sub: OWNER, claims: {}, badKey: false, tokenType: 'DPoP' });
  const state = { text: null as string | null, down: false, changed: 0 };
  const access = new Access({
    async read() { if (state.down) throw new Error('down'); return state.text; },
    async write(t) { if (state.down) throw new Error('down'); state.text = t; },
  });
  const all: Waiting[] = [{ did: DID, name: '<b>Eve</b>', handle: 'eve.example"x', posts: [{ title: '<script>alert(1)</script>', url: 'https://a.example/?a=1&b="' }] }];
  const manage = new Manage({
    origin: ORIGIN, issuer: provider.issuer, clientId: 'portfolio', clientSecret: 's3cret', subject: OWNER, access, insecure: true,
    waiting: () => all.filter((w) => !access.of(w.did)), changed: () => { state.changed++; },
  });
  const jar = new Map<string, string>();
  const ask = async (over: Partial<ManageRequest> = {}): Promise<ManageReply> => {
    const r = await manage.respond({ method: 'GET', url: '/admin', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...over });
    for (const c of [r.headers['set-cookie'] ?? []].flat()) {
      assert.match(c, /^__Host-[a-z-]+=[\w-]*; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/);
      const [k, v] = c.split(';')[0]!.split('=') as [string, string];
      if (v) jar.set(k, v); else jar.delete(k);
    }
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(String(r.headers['content-security-policy']), /^default-src 'none';/);
    return r;
  };
  /** The provider sends the browser back. */
  const back = async (over: Record<string, string> = {}) => {
    const to = new URL(String((await ask()).headers.location));
    const code = randomBytes(8).toString('hex');
    provider.codes.set(code, to.searchParams);
    return `/admin/callback?${new URLSearchParams({ code, state: to.searchParams.get('state')!, ...over })}`;
  };
  const post = (form: Record<string, string>, over: Partial<ManageRequest> = {}) => ask({
    method: 'POST', url: '/admin/accounts', origin: ORIGIN, contentType: 'application/x-www-form-urlencoded', body: String(new URLSearchParams(form)), ...over,
  });
  return { state, access, jar, ask, back, post };
}

test('without a session: only the way to sign in, with PKCE, a nonce and a recent sign-in', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { ask, jar, post, state } = setup();
  const r = await ask();
  assert.equal(r.status, 303);
  assert.equal(r.body, '');
  const to = new URL(String(r.headers.location)), q = (k: string) => to.searchParams.get(k);
  assert.equal(to.origin + to.pathname, `${provider.issuer}/auth`);
  assert.deepEqual([q('client_id'), q('response_type'), q('scope'), q('redirect_uri'), q('code_challenge_method'), q('max_age')],
    ['portfolio', 'code', 'openid', `${ORIGIN}/admin/callback`, 'S256', '600']);
  assert.ok(q('state') && q('nonce') && q('code_challenge'));
  assert.ok(!jar.get('__Host-admin-login')!.includes(q('state')!));
  assert.equal((await post({ did: DID, to: 'allow' })).status, 403);
  jar.set('__Host-admin', 'x'.repeat(43));
  assert.equal((await ask()).status, 303);
  assert.equal((await ask({ url: '/admin/else' })).status, 404);
  assert.equal(state.text, null);
});

test('the owner signs in, allows, blocks and takes it back', async () => {
  const { ask, back, post, access, state, jar } = setup();
  const r = await ask({ url: await back() });
  assert.deepEqual([r.status, r.headers.location], [303, '/admin']);
  assert.ok(jar.get('__Host-admin') && !jar.has('__Host-admin-login'));
  const page = String((await ask()).body);
  assert.match(page, /確認待ち（1）[\s\S]*許可（0）[\s\S]*ブロック（0）/);
  // what other accounts wrote stays text
  assert.doesNotMatch(page, /<script|<b>Eve|b="/);
  assert.match(page, /&#60;b&#62;Eve/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  for (const [to, title] of [['allow', '許可'], ['block', 'ブロック'], ['wait', '確認待ち']] as const) {
    const p = await post({ csrf, did: DID, to });
    assert.deepEqual([p.status, p.headers.location], [303, '/admin']);
    assert.equal(access.of(DID), to === 'wait' ? undefined : to);
    assert.match(String((await ask()).body), new RegExp(`<h2>${title}（1）`));
  }
  assert.equal(state.changed, 3);
  // forged or odd requests change nothing
  const bad: [Record<string, string>, Partial<ManageRequest>][] = [
    [{ did: DID, to: 'allow' }, {}], [{ csrf: 'x', did: DID, to: 'allow' }, {}],
    [{ csrf, did: DID, to: 'allow' }, { origin: 'https://evil.example' }], [{ csrf, did: DID, to: 'allow' }, { origin: 'null' }], [{ csrf, did: DID, to: 'allow' }, { origin: undefined }],
    [{ csrf, did: DID, to: 'allow' }, { contentType: 'text/plain' }],
    [{ csrf, did: DID, to: 'toString' }, {}], [{ csrf, did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb', to: 'allow' }, {}],
  ];
  for (const [form, over] of bad) assert.ok((await post(form, over)).status >= 400, JSON.stringify([form, over]));
  assert.equal((await ask({ url: `/admin/accounts?${new URLSearchParams({ csrf, did: DID, to: 'allow' })}` })).status, 404); // no GET
  assert.deepEqual([access.of(DID), state.changed], [undefined, 3]);
  // the signed-in session ends on the server
  const session = jar.get('__Host-admin')!;
  assert.equal((await post({ csrf }, { url: '/admin/signout' })).headers.location, '/');
  assert.ok(!jar.has('__Host-admin'));
  jar.set('__Host-admin', session);
  assert.match(String((await ask()).headers.location), /\/auth\?/);
});

test('an unreadable record is an error, never an empty list to act on', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { ask, back, post, state, access } = setup();
  await ask({ url: await back() });
  const csrf = /name="csrf" value="([^"]+)"/.exec(String((await ask()).body))![1]!;
  state.down = true;
  const r = await ask();
  assert.equal(r.status, 502);
  assert.doesNotMatch(String(r.body), /確認待ち/);
  assert.equal((await post({ csrf, did: DID, to: 'allow' })).status, 502);
  assert.deepEqual([access.of(DID), state.changed], [undefined, 0]);
});

test('nobody else gets in', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const past = Math.floor(Date.now() / 1000) - 3600;
  const cases: [string, number, () => void][] = [
    ['another account', 403, () => { provider.sub = '99999999-2222-4333-8444-555555555555'; }],
    ['a name equal to the subject', 403, () => { provider.sub = 'x'; provider.claims = { preferred_username: OWNER, email: OWNER }; }],
    ['another client', 400, () => { provider.claims = { aud: 'other' }; }],
    ['another issuer', 400, () => { provider.claims = { iss: 'https://evil.example' }; }],
    ['another nonce', 400, () => { provider.claims = { nonce: 'x' }; }],
    ['an expired token', 400, () => { provider.claims = { exp: past }; }],
    ['an old sign-in', 400, () => { provider.claims = { auth_time: past }; }],
    ['a wrong signature', 400, () => { provider.badKey = true; }],
    ['no DPoP binding', 400, () => { provider.tokenType = 'Bearer'; }],
  ];
  for (const [name, status, change] of cases) {
    const { ask, back, jar } = setup();
    change();
    assert.equal((await ask({ url: await back() })).status, status, name);
    assert.ok(!jar.has('__Host-admin'), name);
  }
  // the browser that comes back is the one that left, once; else the provider is not even asked
  const { ask, back, jar } = setup();
  const url = await back(), login = jar.get('__Host-admin-login')!, asked = provider.asked;
  assert.equal((await ask({ url, cookie: '' })).status, 400);
  jar.set('__Host-admin-login', login);
  assert.equal((await ask({ url: await back({ state: 'x' }) })).status, 400);
  jar.set('__Host-admin-login', `${login.slice(0, -2)}xx`);
  assert.equal((await ask({ url })).status, 400);
  assert.equal(provider.asked, asked);
  assert.ok(!jar.has('__Host-admin'));
});
