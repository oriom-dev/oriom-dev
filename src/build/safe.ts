// Markdown from other sites (followed standard.site publications) as HTML that cannot
// run anything: raw HTML in the source stays text, links and images keep only safe
// URLs, and the result goes through an allowlist of tags and attributes once more.
import { Marked, type Tokens } from 'marked';

/** Bluesky's image CDN: the blob, resized and re-encoded (the page's CSP allows this origin). */
export const IMG_ORIGIN = 'https://cdn.bsky.app';
const CID = /^baf[a-z2-7]{20,200}$/;
const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,200}$/;
export const blobImage = (did: string, cid: string) =>
  DID.test(did) && CID.test(cid) ? `${IMG_ORIGIN}/img/feed_fullsize/plain/${did}/${cid}@webp` : '';

/** `blob:<cid>` image references (dev.jisaku.content.markdown) -> the CDN's URL of that blob. */
export const resolveBlobs = (md: string, did: string) =>
  md.replace(/\]\(\s*<?blob:(baf[a-z2-7]{20,200})>?/g, (all, cid: string) => {
    const url = blobImage(did, cid);
    return url ? `](${url}` : all;
  });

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
const safeSrc = (src: string): string | null => {
  const s = decode(src).trim();
  return s.startsWith(`${IMG_ORIGIN}/img/`) && !/[\s"'<>\\]/.test(s) ? s : null;
};

// Tags and the attributes each may keep. Anything else is dropped (its text stays).
const ALLOW: Record<string, string[]> = {
  a: ['href', 'title'], img: ['src', 'alt', 'title', 'loading', 'decoding'],
  p: [], br: [], hr: [], h1: [], h2: [], h3: [], h4: [], h5: [], h6: [],
  ul: [], ol: ['start'], li: [], blockquote: [], pre: [], code: ['class'],
  em: [], strong: [], del: [], s: [], sup: [], sub: [], figure: [], figcaption: [],
  table: [], thead: [], tbody: [], tr: [], th: ['align'], td: ['align'],
  input: ['type', 'checked', 'disabled'], div: ['class'],
};
const VOID = new Set(['br', 'hr', 'img', 'input']);
const ATTR = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function keepAttr(tag: string, name: string, value: string): string | null {
  switch (`${tag}.${name}`) {
    case 'a.href': return safeHref(value);
    case 'img.src': return safeSrc(value);
    case 'img.loading': return value === 'lazy' ? value : null;
    case 'img.decoding': return value === 'async' ? value : null;
    case 'ol.start': return /^\d{1,6}$/.test(value) ? value : null;
    case 'th.align': case 'td.align': return /^(left|center|right)$/.test(value) ? value : null;
    case 'code.class': return /^language-[A-Za-z0-9_+-]{1,40}$/.test(value) ? value : null;
    case 'div.class': return value === 'md' ? value : null;
    case 'input.type': return value === 'checkbox' ? value : null;
    case 'input.checked': case 'input.disabled': return '';
    default: return ALLOW[tag]?.includes(name) ? decode(value) : null;
  }
}

/** Allowlist sanitizer for HTML that marked made: rebuilds every tag from what it may keep. */
export function sanitize(html: string): string {
  return html.split(/(<\/?[a-zA-Z][^<>]*>)/).map((part, i) => {
    if (i % 2 === 0) return part.replace(/</g, '&lt;'); // text (marked escaped it already)
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)([\s\S]*?)\/?>$/.exec(part);
    const tag = m?.[2]!.toLowerCase();
    if (!m || !tag || !(tag in ALLOW)) return '';
    if (m[1]) return VOID.has(tag) ? '' : `</${tag}>`;
    const attrs: string[] = [];
    const seen = new Set<string>();
    for (const a of m[3]!.matchAll(ATTR)) {
      const name = a[1]!.toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      const v = keepAttr(tag, name, a[2] ?? a[3] ?? a[4] ?? '');
      if (v === null) continue;
      attrs.push(v === '' && tag === 'input' ? ` ${name}` : ` ${name}="${esc(v)}"`);
    }
    if (tag === 'img' && !attrs.some((a) => a.startsWith(' src='))) return '';
    return `<${tag}${attrs.join('')}>`;
  }).join('');
}

function renderer(base: string) {
  const marked = new Marked({ gfm: true, breaks: false, async: false });
  marked.use({
    renderer: {
      // raw HTML in the source is shown as text, never as markup
      html({ text, block }: Tokens.HTML | Tokens.Tag) {
        return block ? `<p>${esc(text)}</p>\n` : esc(text);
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
      // a paragraph that is one image: a figure, its title as the caption
      paragraph({ tokens }: Tokens.Paragraph) {
        const only = tokens.filter((t) => !(t.type === 'text' && !t.raw.trim()));
        if (only.length === 1 && only[0]!.type === 'image') {
          const img = only[0] as Tokens.Image;
          const html = this.parser.parseInline([img]);
          if (html.startsWith('<img')) {
            return `<figure>${html.replace(/ title="[^"]*"/, '')}${img.title ? `<figcaption>${esc(img.title)}</figcaption>` : ''}</figure>\n`;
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
 */
export function externalMarkdownHtml(md: string, base: string): string {
  const html = sanitize(renderer(base).parse(md) as string);
  const oneLine = html.split(/(<pre>[\s\S]*?<\/pre>)/).map((part, i) =>
    i % 2 ? part.replace(/\n/g, '&#10;') : part.replace(/>\s*\n\s*</g, '><').replace(/\s*\n\s*/g, ' ')).join('').trim();
  return `<div class="md">${oneLine}</div>`;
}
