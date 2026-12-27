import http from 'node:http';
import { App, type Reply, type Req } from './app.ts';
import { Blobs } from './blobs.ts';
import { Counter } from './counter.ts';
import { http09Server } from './http09.ts';
import { ORIGIN } from '../shared/standard.ts';
import type { Manage, ManageReply } from './manage.ts';
import { startStats } from './stats.ts';

const env = process.env;
const [host, port] = (env.LISTEN ?? '127.0.0.1:8080').split(/:(?=\d+$)/) as [string, string];
const counter = new Counter(env.STATE_DIR ? `${env.STATE_DIR}/counter.json` : undefined);
const stats = startStats(counter, { agentSocket: env.CLUSTER_AGENT_SOCKET });
const app = new App(counter, stats, undefined, env.ADMIN_PATH ?? '');
if (env.NODE_ENV === 'development') app.watch();
const blobs = new Blobs(); // posts' images, from their authors' PDS
// OGP images: resvg and the fonts load in the background
import('./og.ts').then(({ ogMaker }) => ogMaker()).then((m) => {
  app.og = m;
  if (!m) console.warn('og: no fonts (OGP_FONTS), so no OGP images');
}).catch((e) => console.warn('og:', e));

// Run-time pages: the site's own posts (on its PDS, written from the admin page), posts
// for other standard.site publications (src/server/feeds.ts), and the Bluesky replies under every post.
// Only the pages are rebuilt, never the templates.
// Other accounts' posts need the owner's decision (access.ts, kept in S3), made on /admin
// (manage.ts); without that configuration none of them is shown.
let manage: Manage | null = null;
if (env.FEEDS !== '0') {
  const { Feeds } = await import('./feeds.ts');
  const { fetchOwn } = await import('./own.ts');
  const { fetchComments } = await import('./comments.ts');
  const { buildPages } = await import('../build/pages.ts');
  const { setPublication } = await import('../build/render.ts');
  const { loadStandard, loadWorks } = await import('../build/content.ts');
  const feeds = new Feeds(loadStandard().follow);
  const { Access, s3Object } = await import('./access.ts');
  const access = env.ACCESS_S3_URL
    ? new Access(s3Object({ url: env.ACCESS_S3_URL, region: env.AWS_REGION ?? 'garage', accessKeyId: env.AWS_ACCESS_KEY_ID ?? '', secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? '' }))
    : null;
  const decision: import('./feeds.ts').Decision = (did) => access?.of(did);
  let comments: import('../shared/types.ts').Comments = {};
  let gathered = false;
  let own: import('./own.ts').Own | null = null; // the last good read: a PDS hiccup keeps the posts
  const refresh = async () => {
    try { own = await fetchOwn(); } catch (e) { console.warn('own posts:', (e as Error).message); }
    try { await access?.load(); } catch (e) {
      console.warn((e as Error).message);
      if (!access!.ready) setTimeout(tick, 30_000).unref(); // until then nobody else is shown
    }
    await feeds.refresh(new Set(own?.posts.map((p) => p.atUri ?? '')), decision);
    gathered = true;
    const read: typeof comments = {};
    for (const p of posts()) {
      if (!p.bsky) continue;
      try { read[p.path] = await fetchComments(p.bsky.uri); } catch (e) { console.warn(`comments ${p.path}:`, (e as Error).message); }
    }
    comments = read;
    publish();
  };
  const posts = () => [...(own?.posts ?? []), ...feeds.shown(decision)].sort((a, b) => b.date.localeCompare(a.date));
  /** The pages as the decisions are now. */
  const publish = () => {
    const all = posts();
    setPublication(own?.publication ?? '');
    app.publication = own?.publication ?? '';
    blobs.set(all);
    app.setPages(buildPages(loadWorks(), all, comments));
  };
  // one refresh at a time; a request while one runs queues exactly one more
  let running: Promise<void> | null = null, again = false;
  const tick = (): Promise<void> => {
    if (running) { again = true; return running; }
    running = refresh().catch((e) => console.warn('refresh:', e)).finally(() => {
      running = null;
      if (again) { again = false; void tick(); }
    });
    return running;
  };
  void tick();
  setInterval(tick, 10 * 60_000).unref();
  app.onRefresh = () => void tick(); // the admin page asks after it writes
  if (access && env.ADMIN_OIDC_ISSUER) {
    const { readFileSync } = await import('node:fs');
    const { Manage } = await import('./manage.ts');
    const secret = (name: string) => readFileSync(`${env.ADMIN_OIDC_DIR}/${name}`, 'utf8').trim();
    manage = new Manage({
      origin: ORIGIN,
      issuer: env.ADMIN_OIDC_ISSUER,
      clientId: env.ADMIN_OIDC_CLIENT_ID ?? '',
      clientSecret: secret('client-secret'),
      subject: secret('admin-sub'),
      access,
      waiting: () => (gathered ? feeds.waiting(decision) : null),
      changed: () => { publish(); void tick(); }, // at once, then again with comments and new documents
    });
  }
}

// Behind Caddy: trust X-Forwarded-For and -Proto only from it. Directly on this machine
// that is loopback; in the container (TRUST_PROXY=1), whose port is published on the
// host's loopback only, every connection comes through the container network from Caddy.
const TRUST_PROXY = env.TRUST_PROXY === '1';
const loopback = (req: http.IncomingMessage) => TRUST_PROXY || /^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress ?? '');
const clientOf = (req: http.IncomingMessage) => {
  const remote = req.socket.remoteAddress ?? '';
  const fwd = req.headers['x-forwarded-for'];
  return loopback(req) && typeof fwd === 'string' ? fwd.split(',')[0]!.trim() : remote;
};
/** Over TLS: Caddy says so; in development, a browser on this machine (a secure context). */
const secureOf = (req: http.IncomingMessage) =>
  loopback(req) && (req.headers['x-forwarded-proto'] === 'https' || (!TRUST_PROXY && env.NODE_ENV === 'development' && !req.headers['x-forwarded-for']));

const send = (req: http.IncomingMessage, res: http.ServerResponse, reply: Reply | ManageReply) => {
  const body = typeof reply.body === 'string' ? Buffer.from(reply.body) : reply.body;
  res.writeHead(reply.status, { ...reply.headers, 'content-length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
};
const ERROR: Reply = { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, body: 'error\n' };

/** A form's body, bounded: null when it is larger. */
async function formBody(req: http.IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    if ((n += c.length) > 4096) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function managed(m: Manage, req: http.IncomingMessage, res: http.ServerResponse) {
  const body = req.method === 'POST' ? await formBody(req) : '';
  if (body === null) { send(req, res, { status: 413, headers: { 'content-type': 'text/plain', connection: 'close' }, body: 'too large\n' }); return; }
  const h = req.headers;
  send(req, res, await m.respond({ method: req.method ?? '', url: req.url ?? '', cookie: h.cookie, origin: h.origin, contentType: h['content-type'], body }));
}

const server = http.createServer((req, res) => {
  // only over TLS: on plain HTTP the management page is not there at all
  if (manage && secureOf(req) && /^\/admin(?:[/?]|$)/.test(req.url ?? '')) {
    managed(manage, req, res).catch((e) => { console.warn('manage:', (e as Error).message); if (!res.headersSent) send(req, res, ERROR); else res.destroy(); });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain' }).end('Method Not Allowed\n');
    return;
  }
  if (req.url?.startsWith('/blob/')) {
    const pathname = req.url.split('?')[0]!;
    void blobs.respond(pathname).catch((): Reply => ({ status: 502, headers: { 'content-type': 'text/plain' }, body: 'error\n' })).then((reply) => send(req, res, reply));
    return;
  }
  const r: Req = {
    path: req.url ?? '/',
    method: req.method,
    userAgent: req.headers['user-agent'],
    cookie: req.headers.cookie,
    accept: req.headers.accept,
    client: clientOf(req),
    secure: secureOf(req),
    protocol: 'http',
  };
  let reply: Reply;
  try { reply = app.respond(r); }
  catch (e) { console.warn('http:', e); reply = { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'error\n' }; }
  send(req, res, reply);
});
server.keepAliveTimeout = 65_000;
server.listen(Number(port), host, () => console.log(`http on ${host}:${port}`));

if (env.HTTP09_LISTEN) {
  const [h, p] = env.HTTP09_LISTEN.split(/:(?=\d+$)/) as [string, string];
  http09Server(app).listen(Number(p), h, () => console.log(`http/0.9 on ${h}:${p}`));
}

if (env.COAP_PORT) {
  const { coapServer } = await import('./coap.ts');
  coapServer(app, () => JSON.stringify(stats())).listen(Number(env.COAP_PORT), () => console.log(`coap on udp/${env.COAP_PORT}`));
}

if (env.GOPHER_LISTEN) {
  const [h, p] = env.GOPHER_LISTEN.split(/:(?=\d+$)/) as [string, string];
  const { gopherServer } = await import('./gopher.ts');
  gopherServer(app, env.GOPHER_HOST ?? 'oriom.dev', Number(env.GOPHER_PORT ?? 70)).listen(Number(p), h, () => console.log(`gopher on ${h}:${p}`));
}

if (env.GEMINI_LISTEN && env.GEMINI_CERT && env.GEMINI_KEY) {
  const [h, p] = env.GEMINI_LISTEN.split(/:(?=\d+$)/) as [string, string];
  const { readFileSync } = await import('node:fs');
  const { geminiServer } = await import('./gemini.ts');
  geminiServer(app, { cert: readFileSync(env.GEMINI_CERT), key: readFileSync(env.GEMINI_KEY) }).listen(Number(p), h, () => console.log(`gemini on ${h}:${p}`));
}
