// The management page /admin: whose documents the site shows (access.ts). Signing in goes
// through an OpenID provider (oriom ID) as a confidential client with PKCE and DPoP; only
// one subject may enter, compared by `sub` (names and mail addresses can change). Nothing
// of the page is sent without a session, and there is no script in it.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as oidc from 'openid-client';
import { DID } from '../build/safe.ts';
import { SECURITY } from './app.ts';
import type { Access, Standing } from './access.ts';
import type { Waiting } from './feeds.ts';

export interface ManageOptions {
  origin: string; // https://oriom.dev
  issuer: string;
  clientId: string;
  clientSecret: string;
  subject: string; // the only `sub` let in
  access: Access;
  /** Accounts without a decision; null until the documents were gathered once. */
  waiting: () => Waiting[] | null;
  /** After a decision: show the pages accordingly. */
  changed: () => void;
  insecure?: boolean; // tests: a provider on plain HTTP
}
export interface ManageReply { status: number; headers: Record<string, string | string[]>; body: string }
export interface ManageRequest { method: string; url: string; cookie?: string; origin?: string; contentType?: string; body?: string }

const PATH = '/admin';
const DECISIONS = new Map<string, Standing | null>([['allow', 'allow'], ['block', 'block'], ['wait', null]]);
const SESSION = '__Host-admin';
const LOGIN = '__Host-admin-login';
const SESSION_TTL = 3600;
const LOGIN_TTL = 600;
const MAX_AGE = 600; // the sign-in at the provider is at most this old

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const now = () => Math.floor(Date.now() / 1000);
const digest = (s: string) => createHash('sha256').update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const cookieOf = (header: string | undefined, name: string) =>
  header?.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
// Lax: the browser comes back from the provider (another site) with these
const setCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#16181d;--mut:#4d525e;--line:#c6c9d1;--acc:#2446c0;--err:#a3170f}
@media (prefers-color-scheme:dark){:root{--bg:#16171b;--fg:#f1f2f5;--mut:#b4b8c3;--line:#454955;--acc:#a9bcff;--err:#ff9d94}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.7 system-ui,sans-serif}
header{display:flex;align-items:center;gap:1rem;padding:.8rem 1rem;border-bottom:1px solid var(--line)}h1{font-size:1.1rem;margin:0 auto 0 0}
main{max-width:48rem;margin:0 auto;padding:1rem 1rem 4rem}section{margin:0 0 2.2rem}h2{font-size:1.2rem;margin:1rem 0 .4rem}
.who{padding:.9rem 0;border-top:1px solid var(--line)}.who h3{font-size:1rem;margin:0}.id{color:var(--mut);font-size:.85rem;overflow-wrap:anywhere}
ul{margin:.4rem 0;padding-left:1.2rem}li{overflow-wrap:anywhere}a{color:var(--acc)}form{display:flex;flex-wrap:wrap;gap:.6rem;margin:.5rem 0 0}
button{font:inherit;color:var(--fg);background:transparent;padding:.35rem 1rem;border:1px solid var(--fg);border-radius:.4rem;cursor:pointer}
button.main{background:var(--acc);border-color:var(--acc);color:var(--bg)}.none{color:var(--mut)}.err{color:var(--err);font-weight:600}`;

export class Manage {
  private o: ManageOptions;
  private config: Promise<oidc.Configuration> | null = null;
  private sessions = new Map<string, { until: number; csrf: string }>(); // by the token's digest
  private key = randomBytes(32); // seals the login cookie; a restart only means signing in again

  constructor(o: ManageOptions) {
    if (!o.clientSecret || !o.subject) throw new Error('manage: the client secret and the subject are needed');
    this.o = o;
  }

  async respond(r: ManageRequest): Promise<ManageReply> {
    const url = new URL(r.url, this.o.origin);
    const route = `${r.method === 'HEAD' ? 'GET' : r.method} ${url.pathname}`;
    if (route === `GET ${PATH}`) return this.session(r) ? this.page(r) : this.login();
    if (route === `GET ${PATH}/callback`) return this.callback(r, url);
    if (route === `POST ${PATH}/accounts` || route === `POST ${PATH}/signout`) return this.post(r, url.pathname);
    return this.message(404, '見つかりません');
  }

  // ---------------------------------------------------------------- sign-in

  private provider(): Promise<oidc.Configuration> {
    this.config ??= oidc.discovery(new URL(this.o.issuer), this.o.clientId, { id_token_signed_response_alg: 'ES256' },
      oidc.ClientSecretBasic(this.o.clientSecret),
      { timeout: 10, execute: [oidc.enableNonRepudiationChecks, ...(this.o.insecure ? [oidc.allowInsecureRequests] : [])] })
      .catch((e) => { this.config = null; throw e; });
    return this.config;
  }

  private seal(v: unknown): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const text = Buffer.concat([c.update(JSON.stringify(v), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), text]).toString('base64url');
  }

  private open(s: string): { state: string; nonce: string; verifier: string; until: number } | null {
    try {
      const b = Buffer.from(s, 'base64url');
      const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12), { authTagLength: 16 });
      d.setAuthTag(b.subarray(12, 28));
      const v = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
      return v.until > now() ? v : null;
    } catch { return null; }
  }

  private async login(): Promise<ManageReply> {
    let config: oidc.Configuration;
    try { config = await this.provider(); } catch (e) {
      console.warn('manage: provider:', (e as Error).message);
      return this.message(502, 'oriom ID に接続できません');
    }
    const t = { state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier(), until: now() + LOGIN_TTL };
    const to = oidc.buildAuthorizationUrl(config, {
      redirect_uri: `${this.o.origin}${PATH}/callback`,
      scope: 'openid',
      state: t.state,
      nonce: t.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(t.verifier),
      code_challenge_method: 'S256',
      max_age: String(MAX_AGE),
    });
    return this.redirect(to.href, [setCookie(LOGIN, this.seal(t), LOGIN_TTL)]);
  }

  private async callback(r: ManageRequest, url: URL): Promise<ManageReply> {
    const done = [setCookie(LOGIN, '', 0)];
    const t = this.open(cookieOf(r.cookie, LOGIN));
    if (!t || !same(url.searchParams.get('state') ?? '', t.state)) return this.message(400, 'サインインの期限切れ', done);
    let sub: string | undefined;
    try {
      const config = await this.provider();
      const DPoP = oidc.getDPoPHandle(config, await oidc.randomDPoPKeyPair('ES256'));
      const tokens = await oidc.authorizationCodeGrant(config, url, {
        expectedState: t.state, expectedNonce: t.nonce, pkceCodeVerifier: t.verifier, idTokenExpected: true,
        maxAge: MAX_AGE + LOGIN_TTL, // the provider applied MAX_AGE; this adds the time spent there
      }, undefined, { DPoP });
      if (tokens.token_type !== 'dpop') throw new Error('the token is not bound to the DPoP key');
      sub = tokens.claims()?.sub;
    } catch (e) {
      console.warn('manage: sign-in:', (e as Error).message);
      return this.message(400, 'サインインできませんでした', done);
    }
    if (!sub || !same(sub, this.o.subject)) {
      console.warn('manage: another account was refused');
      return this.message(403, '権限のないアカウント', done);
    }
    for (const [k, s] of this.sessions) if (s.until <= now()) this.sessions.delete(k);
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(digest(token).toString('hex'), { until: now() + SESSION_TTL, csrf: randomBytes(32).toString('base64url') });
    return this.redirect(PATH, [...done, setCookie(SESSION, token, SESSION_TTL)]);
  }

  private session(r: ManageRequest) {
    const s = this.sessions.get(digest(cookieOf(r.cookie, SESSION)).toString('hex'));
    return s && s.until > now() ? s : null;
  }

  // ---------------------------------------------------------------- decisions

  private async post(r: ManageRequest, path: string): Promise<ManageReply> {
    const session = this.session(r);
    if (!session) return this.message(403, 'サインインの期限切れ');
    const form = new URLSearchParams(r.body ?? '');
    if (r.origin !== this.o.origin || !/^application\/x-www-form-urlencoded\b/.test(r.contentType ?? '') || !same(form.get('csrf') ?? '', session.csrf)) {
      return this.message(403, '操作を受け付けられません');
    }
    if (path === `${PATH}/signout`) {
      this.sessions.delete(digest(cookieOf(r.cookie, SESSION)).toString('hex'));
      return this.redirect('/', [setCookie(SESSION, '', 0)]);
    }
    const did = form.get('did') ?? '';
    const to = DECISIONS.get(form.get('to') ?? '');
    const who = this.o.access.list().find((e) => e.did === did) ?? this.o.waiting()?.find((w) => w.did === did);
    if (to === undefined || !DID.test(did) || !who) return this.message(400, '操作を受け付けられません');
    try { await this.o.access.decide({ did, name: who.name, handle: who.handle }, to); } catch (e) {
      console.warn('manage:', (e as Error).message);
      return this.message(502, '保存できませんでした');
    }
    this.o.changed();
    return this.redirect(PATH);
  }

  // ---------------------------------------------------------------- pages

  private async page(r: ManageRequest): Promise<ManageReply> {
    const csrf = `<input type="hidden" name="csrf" value="${this.session(r)!.csrf}">`;
    let failed = false;
    try { await this.o.access.load(); } catch (e) { failed = true; console.warn('manage:', (e as Error).message); }
    const buttons = { allow: '許可', block: 'ブロック', wait: '確認待ちに戻す' };
    const who = (w: { did: string; name: string; handle: string }, to: (keyof typeof buttons)[], posts: Waiting['posts'] = []) =>
      `<div class="who"><h3>${esc(w.name)}</h3><div class="id"><a href="https://bsky.app/profile/${esc(w.did)}" target="_blank" rel="noreferrer">${w.handle ? `@${esc(w.handle)}` : 'プロフィール'}</a> ${esc(w.did)}</div>${
        posts.length ? `<ul>${posts.map((p) => `<li><a href="${esc(p.url)}" target="_blank" rel="noreferrer">${esc(p.title)}</a></li>`).join('')}</ul>` : ''
      }<form method="post" action="${PATH}/accounts">${csrf}<input type="hidden" name="did" value="${esc(w.did)}">${
        to.map((k) => `<button name="to" value="${k}"${k === 'allow' ? ' class="main"' : ''}>${buttons[k]}</button>`).join('')}</form></div>`;
    const section = (title: string, rows: string[], none = 'なし') =>
      `<section><h2>${title}（${rows.length}）</h2>${rows.join('') || `<p class="none">${none}</p>`}</section>`;
    const waiting = this.o.waiting();
    const list = this.o.access.list();
    const body = failed ? '<p class="err">許可リストを読み込めません</p>'
      : section('確認待ち', (waiting ?? []).map((w) => who(w, ['allow', 'block'], w.posts)), waiting ? 'なし' : '読み込み中')
      + section('許可', list.filter((e) => e.standing === 'allow').map((e) => who(e, ['block', 'wait'])))
      + section('ブロック', list.filter((e) => e.standing === 'block').map((e) => who(e, ['allow', 'wait'])));
    return this.html(failed ? 502 : 200, '投稿者', body, `<form method="post" action="${PATH}/signout" style="margin:0">${csrf}<button>サインアウト</button></form>`);
  }

  private message(status: number, text: string, cookies: string[] = []): ManageReply {
    return this.html(status, text, `<p>${text}</p><p><a href="${PATH}">投稿者の管理へ</a></p>`, '', cookies);
  }

  private html(status: number, title: string, body: string, side = '', cookies: string[] = []): ManageReply {
    return {
      status,
      headers: { ...this.headers(cookies), 'content-type': 'text/html; charset=utf-8' },
      body: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | oriom.dev 管理</title><link rel="icon" href="/icon.svg"><style>${CSS}</style></head><body><header><h1>${title}</h1>${side}</header><main>${body}</main></body></html>`,
    };
  }

  private redirect(location: string, cookies: string[] = []): ManageReply {
    return { status: 303, headers: { ...this.headers(cookies), location }, body: '' };
  }

  private headers(cookies: string[]): ManageReply['headers'] {
    return {
      ...SECURITY,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      // not no-referrer: browsers would then send `Origin: null` with the forms
      'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...(cookies.length ? { 'set-cookie': cookies } : {}),
    };
  }
}
