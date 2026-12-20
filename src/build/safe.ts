// Markdown from other sites (followed standard.site publications) as HTML that cannot
// run anything: raw HTML in the source stays text, links and images keep only safe
// URLs, and the result goes through an allowlist of tags and attributes once more.
//
// Images are the authors' own blobs, served by this site at /blob/<did>/<cid>
// (src/server/blobs.ts fetches them from the author's PDS): the page's CSP stays
// img-src 'self', whatever domain the other site uses for its images.
import { Marked, type Tokens } from 'marked';

export const CID = /^baf[a-z2-7]{20,200}$/;
export const DID = /^did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.-]{1,200})$/;
/** This site's path of an author's blob. */
export const blobPath = (did: string, cid: string) => (DID.test(did) && CID.test(cid) ? `/blob/${did}/${cid}` : '');
const BLOB_PATH = /^\/blob\/(did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.-]{1,200}))\/(baf[a-z2-7]{20,200})$/;
export const parseBlobPath = (p: string) => {
  const m = BLOB_PATH.exec(p);
  return m ? { did: m[1]!, cid: m[2]! } : null;
};

/**
 * The document's image references -> this site's blob paths, and the CIDs they use.
 * `blob:<cid>` (dev.jisaku.content.markdown) always; an http(s) URL (at.markpub.markdown)
 * only when it ends in a CID listed in the document's `images`, else it stays as written.
 */
export function resolveImages(md: string, did: string, listed: Set<string>): { md: string; cids: Set<string> } {
  const cids = new Set<string>();
  const out = md.replace(/(!\[[^\]\n]*\]\(\s*<?)(blob:(baf[a-z2-7]{20,200})|https?:\/\/[^\s)>]*?\/(baf[a-z2-7]{20,200})(?:[@.][a-z]{3,5})?)(?=>?[\s)])/g,
    (all, head: string, _url: string, blobCid?: string, urlCid?: string) => {
      const cid = blobCid ?? (urlCid && listed.has(urlCid) ? urlCid : '');
      const p = cid ? blobPath(did, cid) : '';
      if (!p) return all;
      cids.add(cid!);
      return `${head}${p}`;
    });
  return { md: out, cids };
}

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": '#39' } as const)[c as '&']};`);

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n' };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (all, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return NAMED[e.toLowerCase()] ?? all;
  });

/** A link target that is safe to keep: http(s), mailto or a fragment; relative ones resolved against `base`. */
export function safeHref(href: string, base?: string): string | null {
  const h = decode(href).replace(/[\u0000- \u007f-\u009f]/g, '');
  if (!h) return null;
  if (h.startsWith('#')) return h;
  try {
    const u = base ? new URL(h, base) : new URL(h);
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' ? u.href : null;
  } catch {
    return null;
  }
}
/** Images load only from this site's blob paths. */
const safeSrc = (src: string): string | null => {
  const s = decode(src).trim();
  return BLOB_PATH.test(s) ? s : null;
};

// YouTube links alone in a paragraph become youtube-nocookie.com embeds (CSP frame-src).
export const VIDEO_ORIGIN = 'https://www.youtube-nocookie.com';
const EMBED = /^https:\/\/www\.youtube-nocookie\.com\/embed\/[A-Za-z0-9_-]{11}(?:\?start=\d{1,6})?$/;
const IFRAME_ALLOW = 'accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen';
export function youtubeEmbed(href: string): string | null {
  let u: URL;
  try { u = new URL(href); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = '';
  if (host === 'youtu.be') id = u.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.pathname === '/watch' ? u.searchParams.get('v') ?? '' : /^\/(?:embed|shorts|live)\/([^/]+)/.exec(u.pathname)?.[1] ?? '';
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const t = u.searchParams.get('t') ?? u.searchParams.get('start') ?? '';
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(t);
  const start = t && m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
  return `${VIDEO_ORIGIN}/embed/${id}${start > 0 && start < 1e6 ? `?start=${start}` : ''}`;
}

// Tags and the attributes each may keep. Anything else is dropped (its text stays).
const ALLOW: Record<string, string[]> = {
  a: ['href', 'title'], img: ['src', 'alt', 'title', 'loading', 'decoding'],
  p: [], br: [], hr: [], h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
  ul: [], ol: ['start'], li: [], blockquote: [], pre: [], code: ['class'],
  em: [], strong: [], del: [], s: [], sup: [], sub: [], figure: ['class'], figcaption: [],
  table: [], thead: [], tbody: [], tr: [], th: ['align'], td: ['align'],
  input: ['type', 'checked', 'disabled'], div: ['class'],
  iframe: ['src', 'title', 'loading', 'allow', 'allowfullscreen', 'referrerpolicy'],
};
const VOID = new Set(['br', 'hr', 'img', 'input']);
const ATTR = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const FLAG = new Set(['input.checked', 'input.disabled', 'iframe.allowfullscreen']);

function keepAttr(tag: string, name: string, value: string): string | null {
  const v = decode(value);
  switch (`${tag}.${name}`) {
    case 'a.href': return safeHref(value);
    case 'img.src': return safeSrc(value);
    case 'img.loading': case 'iframe.loading': return v === 'lazy' ? v : null;
    case 'img.decoding': return v === 'async' ? v : null;
    case 'ol.start': return /^\d{1,6}$/.test(v) ? v : null;
    case 'th.align': case 'td.align': return /^(left|center|right)$/.test(v) ? v : null;
    case 'code.class': return /^language-[A-Za-z0-9_+-]{1,40}$/.test(v) ? v : null;
    case 'div.class': return v === 'md' ? v : null;
    case 'figure.class': return v === 'video' ? v : null;
    case 'input.type': return v === 'checkbox' ? v : null;
    case 'iframe.src': return EMBED.test(v) ? v : null;
    case 'iframe.allow': return v === IFRAME_ALLOW ? v : null;
    case 'iframe.referrerpolicy': return v === 'strict-origin-when-cross-origin' ? v : null;
    default:
      if (FLAG.has(`${tag}.${name}`)) return '';
      if (name === 'id') return /^[\p{L}\p{N}_-]{1,120}$/u.test(v) ? v : null;
      return ALLOW[tag]?.includes(name) ? v : null;
  }
}

/** Allowlist sanitizer for HTML that marked made: rebuilds every tag from what it may keep. */
export function sanitize(html: string): string {
  let dropped = 0; // frames dropped: their end tags go too
  return html.split(/(<\/?[a-zA-Z][^<>]*>)/).map((part, i) => {
    if (i % 2 === 0) return part.replace(/</g, '&lt;'); // text (marked escaped it already)
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)([\s\S]*?)\/?>$/.exec(part);
    const tag = m?.[2]!.toLowerCase();
    if (!m || !tag || !(tag in ALLOW)) return '';
    if (m[1]) {
      if (tag === 'iframe' && dropped) { dropped--; return ''; }
      return VOID.has(tag) ? '' : `</${tag}>`;
    }
    const attrs: string[] = [];
    const seen = new Set<string>();
    for (const a of m[3]!.matchAll(ATTR)) {
      const name = a[1]!.toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      const v = keepAttr(tag, name, a[2] ?? a[3] ?? a[4] ?? '');
      if (v === null) continue;
      attrs.push(FLAG.has(`${tag}.${name}`) ? ` ${name}` : ` ${name}="${esc(v)}"`);
    }
    // an image or a frame without its (allowed) source is nothing
    if ((tag === 'img' || tag === 'iframe') && !attrs.some((a) => a.startsWith(' src='))) {
      if (tag === 'iframe') dropped++;
      return '';
    }
    return `<${tag}${attrs.join('')}>`;
  }).join('');
}

/** Heading text -> an id: letters, digits, - and _ (any script); repeats get -2, -3 … */
export function headingIds() {
  const used = new Map<string, number>([['c', 1]]); // #c is the popup's own content
  return (text: string) => {
    const base = text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 100) || 'section';
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  };
}

function renderer(base: string, breaks: boolean) {
  const marked = new Marked({ gfm: true, breaks, async: false });
  const idOf = headingIds();
  const plain = (tokens: Tokens.Generic[] | undefined): string =>
    (tokens ?? []).map((t) => ('tokens' in t && t.tokens ? plain(t.tokens as Tokens.Generic[]) : (t as { text?: string }).text ?? '')).join('');
  marked.use({
    renderer: {
      // raw HTML in the source is shown as text, never as markup
      html({ text, block }: Tokens.HTML | Tokens.Tag) {
        return block ? `<p>${esc(text)}</p>\n` : esc(text);
      },
      heading({ tokens, depth }: Tokens.Heading) {
        return `<h${depth} id="${esc(idOf(plain(tokens)))}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      link({ href, title, tokens }: Tokens.Link) {
        const inner = this.parser.parseInline(tokens);
        const h = safeHref(href, base);
        return h ? `<a href="${esc(h)}"${title ? ` title="${esc(title)}"` : ''}>${inner}</a>` : inner;
      },
      image({ href, title, text }: Tokens.Image) {
        const src = safeSrc(href);
        if (!src) {
          // an image the page may not load: its alt text, linked when the URL is safe
          const h = safeHref(href, base);
          return h ? `<a href="${esc(h)}">${esc(text || h)}</a>` : esc(text);
        }
        return `<img src="${esc(src)}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ''} loading="lazy" decoding="async">`;
      },
      paragraph({ tokens }: Tokens.Paragraph) {
        const only = tokens.filter((t) => !(t.type === 'text' && !t.raw.trim()));
        const one = only.length === 1 ? only[0]! : null;
        // one image: a figure, its title as the caption
        if (one?.type === 'image') {
          const img = one as Tokens.Image;
          const html = this.parser.parseInline([img]);
          if (html.startsWith('<img')) {
            return `<figure>${html.replace(/ title="[^"]*"/, '')}${img.title ? `<figcaption>${esc(img.title)}</figcaption>` : ''}</figure>\n`;
          }
        }
        // one YouTube link: the video, its text as the caption unless it is the URL
        if (one?.type === 'link') {
          const link = one as Tokens.Link;
          const src = youtubeEmbed(link.href);
          if (src) {
            const text = plain(link.tokens).trim();
            const caption = text && text !== link.href && !/^https?:\/\//.test(text) ? text : '';
            return `<figure class="video"><iframe src="${esc(src)}" title="${esc(caption || 'YouTube')}" loading="lazy" allow="${IFRAME_ALLOW}" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`
              + `${caption ? `<figcaption>${esc(caption)}</figcaption>` : ''}</figure>\n`;
          }
        }
        return `<p>${this.parser.parseInline(tokens)}</p>\n`;
      },
    },
  });
  return marked;
}

/**
 * Markdown from another site -> sanitized HTML, as one line wrapped in `<div class="md">`:
 * the page's own Markdown pass then keeps it as a single HTML block, untouched
 * (newlines in code blocks become `&#10;`; between tags they go, in text they are spaces).
 * `breaks`: a single newline is a line break (dev.jisaku.content.markdown), or not (GFM).
 */
export function externalMarkdownHtml(md: string, base: string, breaks = false): string {
  const html = sanitize(renderer(base, breaks).parse(md) as string);
  const oneLine = html.split(/(<pre>[\s\S]*?<\/pre>)/).map((part, i) =>
    i % 2 ? part.replace(/\n/g, '&#10;') : part.replace(/>\s*\n\s*</g, '><').replace(/\s*\n\s*/g, ' ')).join('').trim();
  return `<div class="md">${oneLine}</div>`;
}
