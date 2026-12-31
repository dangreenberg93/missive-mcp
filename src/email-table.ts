/**
 * Tables in emails.
 *
 * There is one house style, applied here so that no caller has to write table HTML. A table can
 * arrive three ways: as structured data (`tables`), as a Markdown pipe table, or as HTML. Styles
 * are inline because Missive and most mail apps drop <style> blocks.
 */

const FONT = 'font-family:Arial,sans-serif';
const CELL = 'border:1px solid #ccc;padding:6px 10px';
const WRAPPER_STYLE = `${FONT};font-size:14px;color:#222`;
const HEADER_ROW_STYLE = 'background:#f2f2f2';
const HIGHLIGHT_ROW_STYLE = 'background:#fff3cd';

export type Align = 'left' | 'right' | 'center';

export interface EmailTable {
  columns: (string | { header: string; align?: Align })[];
  rows: (string | number | null)[][];
  highlight_rows?: number[];
  total_row?: boolean;
}

const tableTag = `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;${FONT};font-size:13px">`;

/** Renders cells that are already safe inline HTML. */
function renderTable(
  headers: string[],
  rows: string[][],
  aligns: Align[],
  options: { highlight?: Set<number>; total?: boolean } = {}
): string {
  const head = headers
    .map((text, i) => `<th style="${CELL};text-align:${aligns[i]}">${text}</th>`)
    .join('');
  const body = rows.map((row, index) => {
    const bold = options.total && index === rows.length - 1;
    const cells = row
      .map((text, i) => {
        const align = aligns[i] === 'left' ? '' : `;text-align:${aligns[i]}`;
        return `<td style="${CELL}${align}">${bold && text ? `<strong>${text}</strong>` : text || '&nbsp;'}</td>`;
      })
      .join('');
    const style = options.highlight?.has(index + 1) ? ` style="${HIGHLIGHT_ROW_STYLE}"` : '';
    return `<tr${style}>${cells}</tr>`;
  });
  return `${tableTag}<tbody><tr style="${HEADER_ROW_STYLE}">${head}</tr>${body.join('')}</tbody></table>`;
}

/** Throws when the data does not fit together, before any draft exists. */
export function renderEmailTable(table: EmailTable, cellHtml: (text: string) => string): string {
  const columns = table.columns.map((column) => (typeof column === 'string' ? { header: column } : column));
  table.rows.forEach((row, index) => {
    if (row.length !== columns.length) {
      throw new Error(`Table row ${index + 1} has ${row.length} cells, but there are ${columns.length} columns.`);
    }
  });
  const outside = (table.highlight_rows ?? []).find((row) => row > table.rows.length);
  if (outside !== undefined) {
    throw new Error(`highlight_rows has row ${outside}, but the table has ${table.rows.length} rows.`);
  }
  return renderTable(
    columns.map((column) => cellHtml(column.header)),
    table.rows.map((row) => row.map((cell) => (cell === null ? '' : cellHtml(String(cell))))),
    columns.map((column) => ('align' in column && column.align) || 'left'),
    { highlight: new Set(table.highlight_rows), total: table.total_row }
  );
}

// --- Markdown ---

const DELIMITER_ROW = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

/** Replaces each Markdown pipe table in `text` with whatever `replace` returns for its HTML. */
export function replaceMarkdownTables(
  text: string,
  cellHtml: (text: string) => string,
  replace: (html: string) => string
): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const headers = lines[i].includes('|') ? splitRow(lines[i]) : [];
    const delimiter = lines[i + 1] ?? '';
    const isTable =
      headers.length > 0 &&
      delimiter.includes('|') &&
      DELIMITER_ROW.test(delimiter) &&
      splitRow(delimiter).length === headers.length;
    if (!isTable) {
      out.push(lines[i]);
      continue;
    }
    const aligns = splitRow(delimiter).map(
      (mark): Align => (/^:-+:$/.test(mark) ? 'center' : /-:$/.test(mark) ? 'right' : 'left')
    );
    const rows: string[][] = [];
    let next = i + 2;
    for (; next < lines.length && lines[next].includes('|'); next++) {
      const cells = splitRow(lines[next]);
      // Extra cells stay visible in the last column rather than disappearing.
      if (cells.length > headers.length) {
        cells.push(cells.splice(headers.length - 1).join(' | '));
      }
      while (cells.length < headers.length) cells.push('');
      rows.push(cells.map(cellHtml));
    }
    out.push(replace(renderTable(headers.map(cellHtml), rows, aligns)));
    i = next - 1;
  }
  return out.join('\n');
}

// --- HTML ---

/** Replaces each complete outermost <table> with whatever `replace` returns for it. */
export function replaceHtmlTables(html: string, replace: (table: string) => string): string {
  const tags = /<(\/?)table\b[^>]*>/gi;
  let out = '';
  let copied = 0;
  let depth = 0;
  let start = 0;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      out += html.slice(copied, start) + replace(html.slice(start, tags.lastIndex));
      copied = tags.lastIndex;
    }
  }
  return out + html.slice(copied);
}

/** Gives a plain HTML table the house style. A table that has any styling of its own is kept as is. */
export function styleHtmlTable(table: string): string {
  if (/<(table|tr|td|th)\b[^>]*\b(style|bgcolor|border|class)\s*=/i.test(table)) return table;
  return table
    .replace(/<table\b[^>]*>/gi, tableTag)
    .replace(/<tr\b([^>]*)>(?=\s*<th\b)/gi, `<tr$1 style="${HEADER_ROW_STYLE}">`)
    .replace(/<th\b([^>]*)>/gi, `<th$1 style="${CELL};text-align:left">`)
    .replace(/<td\b([^>]*)>/gi, `<td$1 style="${CELL}">`);
}

/** Text around a table gets the same font as the table. */
export function wrapInHouseFont(html: string): string {
  return /^<div\b[^>]*font-family/i.test(html) ? html : `<div style="${WRAPPER_STYLE}">${html}</div>`;
}

export function tableShape(html: string): { tables: number; rows: number; cells: number } {
  const count = (tag: RegExp) => html.match(tag)?.length ?? 0;
  return { tables: count(/<table\b/gi), rows: count(/<tr\b/gi), cells: count(/<t[dh]\b/gi) };
}
