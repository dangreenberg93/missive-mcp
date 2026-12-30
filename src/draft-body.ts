/**
 * Draft body handling.
 *
 * Missive sanitizes draft HTML silently and still answers 201: an unknown tag such as
 * `<name@example.com>` or `<PO number>` is deleted, and an unclosed `<a`, `<style>` or `<!--`
 * drops everything after it. It also treats the body as HTML, so plain-text newlines collapse.
 * We therefore normalize the body before sending and compare what was stored afterwards.
 */

const HTML_TAGS = new Set(
  (
    'a abbr address article b big blockquote body br caption center cite code col colgroup dd del div dl dt em ' +
    'figcaption figure font footer h1 h2 h3 h4 h5 h6 head header hr html i img ins kbd li main mark ol p pre q s ' +
    'samp section small span strike strong style sub sup table tbody td tfoot th thead title tr tt u ul var'
  ).split(' ')
);

const BLOCK_TAG = /<(br|div|p|table|ul|ol|li|h[1-6]|blockquote|pre|hr)\b/i;

/** Escape every `<` that does not open or close a complete, known HTML tag. */
function escapeStrayAngles(html: string): string {
  return html.replace(/<(?:(\/?)([a-z][a-z0-9]*)(\s[^<>]*|\/)?>)?/gi, (match, _slash, name?: string) =>
    name && HTML_TAGS.has(name.toLowerCase()) ? match : match.replace('<', '&lt;').replace(/>$/, '&gt;')
  );
}

/** Turn a caller-supplied body (HTML or plain text) into HTML that Missive stores unchanged. */
export function toDraftHtml(body: string): string {
  let html = body
    .trim()
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Whatever is left of these has no closing tag, and would swallow the rest of the body.
    .replace(/<\/?(style|script|title)\b[^>]*>/gi, '');

  html = escapeStrayAngles(html);

  if (!BLOCK_TAG.test(html)) {
    return html.replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
  }

  // Missive renders <p> without spacing; its docs ask for <div> plus an empty <div>.
  // Tables are left alone: an extra spacer inside a cell would change the layout.
  if (/<p[\s>]/i.test(html) && !/<table\b/i.test(html)) {
    html = html
      .replace(/<p(\s[^>]*)?>/gi, '<div$1>')
      .replace(/<\/p\s*>/gi, '</div><div><br></div>')
      .replace(/(<div><br><\/div>\s*)+$/, '');
  }
  return html;
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Readable text of an HTML fragment. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (match, code) => {
      const n = Number(code);
      return n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
    .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match)
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasContent(html: string): boolean {
  return htmlToText(html) !== '' || /<img\b/i.test(html);
}

/** The part of a stored draft the author wrote: without Missive's signature and quoted history. */
export function authoredPart(storedHtml: string): string {
  const cut = storedHtml.search(/<div[^>]*class="missive_(signature|quote)"/i);
  if (cut === -1) return storedHtml;
  // Missive puts "<div>On <date>, <sender> wrote:</div>" right before the quote.
  return storedHtml.slice(0, cut).replace(/(<div><br><\/div>)?\s*<div>On [^<]*wrote:<\/div>\s*$/, '');
}

function words(html: string): string[] {
  return htmlToText(html.replace(/&(?!(nbsp|amp|lt|gt|quot|apos);)[a-z]+;/gi, ' '))
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * True when the stored draft still contains the body we sent. Compares words rather than HTML,
 * because Missive rewrites markup and entities; a small shortfall is tolerated for that reason.
 */
export function bodyWasStored(sentHtml: string, storedHtml: string): boolean {
  const sent = words(authoredPart(sentHtml));
  if (sent.length === 0) return true;

  const available = new Map<string, number>();
  for (const word of words(authoredPart(storedHtml))) {
    available.set(word, (available.get(word) ?? 0) + 1);
  }
  let found = 0;
  for (const word of sent) {
    const left = available.get(word) ?? 0;
    if (left > 0) {
      found++;
      available.set(word, left - 1);
    }
  }
  return found / sent.length >= 0.95;
}
