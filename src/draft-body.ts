/**
 * Draft body handling.
 *
 * Missive sanitizes draft HTML silently and still answers 201: an unknown tag such as
 * `<name@example.com>` or `<PO number>` is deleted, and an unclosed `<a`, `<style>` or `<!--`
 * drops everything after it. It also treats the body as HTML, so plain-text newlines collapse.
 * We therefore normalize the body before sending and compare what was stored afterwards.
 */

import {
  renderEmailTable,
  replaceHtmlTables,
  replaceMarkdownTables,
  styleHtmlTable,
  wrapInHouseFont,
  type EmailTable,
} from './email-table.js';

const HTML_TAGS = new Set(
  (
    'a abbr address article b big blockquote body br caption center cite code col colgroup dd del div dl dt em ' +
    'figcaption figure font footer h1 h2 h3 h4 h5 h6 head header hr html i img ins kbd li main mark ol p pre q s ' +
    'samp section small span strike strong style sub sup table tbody td tfoot th thead title tr tt u ul var'
  ).split(' ')
);

/** What a table cell may contain. Anything else could break out of the cell. */
const CELL_TAGS = new Set('a b br em font i s small span strong sub sup u'.split(' '));

const BLOCK_TAG = /<(br|div|p|table|ul|ol|li|h[1-6]|blockquote|pre|hr)\b/i;

/** Escape every `<` that does not open or close a complete tag from `allowed`. */
function escapeStrayAngles(html: string, allowed = HTML_TAGS): string {
  return html.replace(/<(?:(\/?)([a-z][a-z0-9]*)(\s[^<>]*|\/)?>)?/gi, (match, _slash, name?: string) =>
    name && allowed.has(name.toLowerCase()) ? match : match.replace('<', '&lt;').replace(/>$/, '&gt;')
  );
}

/** Cell text to HTML: **bold** and simple inline tags work, line breaks are kept. */
function cellHtml(text: string): string {
  return escapeStrayAngles(text.trim(), CELL_TAGS)
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<strong>$1</strong>')
    .replace(/\r\n?|\n/g, '<br>');
}

const SPACER_OR_OPEN_TAG = /(<div><br><\/div>|<(div|td|li|blockquote|body)\b[^>]*>)\s*$/i;

/** Puts a table where `marker` stands, with one blank line above and below it. */
function placeTable(html: string, marker: string, table: string): string {
  const at = html.indexOf(marker);
  const before = html.slice(0, at).replace(/(\s|<br\s*\/?>)+$/i, '');
  const after = html.slice(at + marker.length).replace(/^(\s|<br\s*\/?>)+/i, '');
  let gapAbove = '';
  if (before && !SPACER_OR_OPEN_TAG.test(html.slice(0, at))) {
    gapAbove = /<\/(div|p|table|ul|ol|h[1-6])>$/i.test(before) ? '<br>' : '<br><br>';
  }
  const gapBelow = after && !/^(<\/|<div><br><\/div>)/i.test(after) ? '<br>' : '';
  // A spacer or an opening tag right above ends in <br> or >, which must stay.
  return (gapAbove ? before + gapAbove : html.slice(0, at)) + table + gapBelow + after;
}

/**
 * Turn a caller-supplied body (HTML or plain text) into HTML that Missive stores unchanged.
 * `{{table1}}` in the body marks where the first of `tables` goes, and so on.
 */
export function toDraftHtml(body: string, tables: EmailTable[] = []): string {
  let html = body
    .trim()
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Whatever is left of these has no closing tag, and would swallow the rest of the body.
    .replace(/<\/?(style|script|title)\b[^>]*>/gi, '');

  html = escapeStrayAngles(html);

  // Tables come out first, so that the paragraph handling below cannot touch their cells.
  const placed: string[] = [];
  const take = (table: string) => `\uE000${placed.push(table) - 1}\uE001`;
  html = replaceHtmlTables(html, (table) => take(styleHtmlTable(table)));
  html = replaceMarkdownTables(html, cellHtml, take);
  tables.forEach((table, index) => {
    const marker = `{{table${index + 1}}}`;
    if (html.split(marker).length !== 2) {
      throw new Error(`Put ${marker} exactly once in the body, on its own line, where table ${index + 1} belongs.`);
    }
    html = html.replace(marker, take(renderEmailTable(table, cellHtml)));
  });
  const unused = html.match(/\{\{table\d*\}\}/);
  if (unused) throw new Error(`The body has ${unused[0]}, but no such table was passed in tables.`);

  if (!BLOCK_TAG.test(html)) {
    html = html.replace(/\n/g, '<br>');
  } else if (/<p[\s>]/i.test(html)) {
    // Missive renders <p> without spacing; its docs ask for <div> plus an empty <div>.
    html = html
      .replace(/<p(\s[^>]*)?>/gi, '<div$1>')
      .replace(/<\/p\s*>/gi, '</div><div><br></div>')
      .replace(/(<div><br><\/div>\s*)+$/, '');
  }

  placed.forEach((table, index) => {
    html = placeTable(html, `\uE000${index}\uE001`, table);
  });
  return placed.length > 0 ? wrapInHouseFont(html) : html;
}

const ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·', deg: '°', times: '×', frac12: '½', frac14: '¼',
  frac34: '¾', euro: '€', pound: '£', cent: '¢', copy: '©', reg: '®', trade: '™', zwnj: '', zwj: '', shy: '',
};

/** Readable text of an HTML fragment. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+|x[\da-f]+);/gi, (match, code) => {
      const n = Number(/^x/i.test(code) ? `0${code}` : code);
      return n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
    .replace(/&([a-z]+\d*);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Text of an HTML email for reading: keeps line breaks, and shows data tables as Markdown.
 * Tables used only for layout (nested, one column or one row) become plain lines.
 */
export function htmlToReadableText(html: string): string {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const tables: string[] = [];
  // Matches only tables without another table inside.
  const withTables = cleaned.replace(/<table\b(?:(?!<table\b)[\s\S])*?<\/table\s*>/gi, (table) => {
    const rows = (table.match(/<tr\b[\s\S]*?(?=<tr\b|<\/table)/gi) ?? [])
      .map((row) =>
        (row.match(/<t[dh]\b[\s\S]*?(?=<t[dh]\b|<\/tr|$)/gi) ?? []).map((cell) => htmlToText(cell).replace(/\|/g, '\\|'))
      )
      .filter((cells) => cells.some((cell) => cell !== ''));
    const columns = Math.max(0, ...rows.map((cells) => cells.length));
    if (rows.length < 2 || columns < 2) return table;
    const line = (cells: string[]) => `| ${Array.from({ length: columns }, (_, i) => cells[i] ?? '').join(' | ')} |`;
    tables.push([line(rows[0]), `|${' --- |'.repeat(columns)}`, ...rows.slice(1).map(line)].join('\n'));
    return `<br>\uE100${tables.length - 1}\uE101<br>`;
  });
  return withTables
    .replace(/\s+/g, ' ')
    .split(/<br\s*\/?>|<\/(?:p|div|tr|li|h[1-6]|blockquote|table)\s*>/i)
    .map(htmlToText)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\uE100(\d+)\uE101/g, (match, index) => tables[Number(index)] ?? match)
    .trim();
}

export function hasContent(html: string): boolean {
  return htmlToText(html) !== '' || /<img\b/i.test(html);
}

/**
 * Splits a stored draft into what the author wrote and what Missive added below it: the blank
 * line, the signature and the quoted history.
 */
export function splitStoredBody(storedHtml: string): { authored: string; added: string } {
  const cut = storedHtml.search(/<div[^>]*class="missive_(signature|quote)"/i);
  if (cut === -1) return { authored: storedHtml, added: '' };
  const authored = storedHtml
    .slice(0, cut)
    // Missive puts "<div>On <date>, <sender> wrote:</div>" right before the quote.
    .replace(/\s*<div>On [^<]*wrote:<\/div>\s*$/, '')
    .replace(/(\s*(<div><br\s*\/?><\/div>|<br\s*\/?>))+\s*$/i, '');
  return { authored, added: storedHtml.slice(authored.length) };
}

export function authoredPart(storedHtml: string): string {
  return splitStoredBody(storedHtml).authored;
}

/** The signature Missive added to a draft, as text. Empty if there is none. */
export function signatureText(storedHtml: string): string {
  const { added } = splitStoredBody(storedHtml);
  const start = added.search(/<div[^>]*class="missive_signature"/i);
  if (start === -1) return '';
  const quote = added.search(/<div>On [^<]*wrote:<\/div>|<div[^>]*class="missive_quote"/i);
  return htmlToText(added.slice(start, quote > start ? quote : undefined));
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
