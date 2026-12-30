import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText, toDraftHtml } from '../dist/draft-body.js';
import { tableShape } from '../dist/email-table.js';

const TABLE = { columns: ['Item', { header: 'Qty', align: 'right' }], rows: [['Caps', '1,200 cases'], ['Jars', 800]] };
const cells = (html) => [...html.matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/g)].map((m) => m[1]);

test('a structured table is styled inline and placed at its marker, with a gap around it', () => {
  const html = toDraftHtml('Hi Sam -\n\nThe plan:\n\n{{table1}}\n\nThanks', [TABLE]);
  assert.match(html, /^<div style="font-family:Arial[^>]*>Hi Sam -<br><br>The plan:<br><br><table /);
  assert.match(html, /<\/table><br>Thanks<\/div>$/);
  assert.match(html, /<tr style="background:#f2f2f2"><th style="border:1px solid #ccc/);
  assert.match(html, /text-align:right">1,200 cases</);
  assert.deepEqual(cells(html), ['Item', 'Qty', 'Caps', '1,200 cases', 'Jars', '800']);
});

test('structured, Markdown and plain HTML tables come out the same', () => {
  const plain = { columns: ['A', 'B'], rows: [['1', '2'], ['3', '4']] };
  const structured = toDraftHtml('x\n\n{{table1}}\n\ny', [plain]);
  assert.equal(toDraftHtml('x\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\ny'), structured);
  assert.equal(
    toDraftHtml('x<br><br><table><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></tbody></table>y'),
    structured
  );
});

test('highlighted and total rows', () => {
  const html = toDraftHtml('{{table1}}', [{ ...TABLE, highlight_rows: [1], total_row: true }]);
  assert.match(html, /<tr style="background:#fff3cd"><td[^>]*>Caps</);
  assert.match(html, /<strong>Jars<\/strong>/);
  assert.doesNotMatch(html, /<strong>Caps/);
});

test('cell text cannot be lost or break the table', () => {
  const html = toDraftHtml('{{table1}}', [
    { columns: ['A', 'B'], rows: [['<PO 12>', '</td></table>'], ['**bold**\nline', null], ['$& $1', 'a | b']] },
  ]);
  assert.deepEqual(tableShape(html), { tables: 1, rows: 4, cells: 8 });
  assert.match(htmlToText(html), /<PO 12> <\/td><\/table> bold line \$& \$1 a \| b/);
});

test('mistakes are refused before a draft exists', () => {
  assert.throws(() => toDraftHtml('no marker', [TABLE]), /Put \{\{table1\}\} exactly once/);
  assert.throws(() => toDraftHtml('{{table1}} {{table2}}', [TABLE]), /no such table/);
  assert.throws(() => toDraftHtml('{{table1}}', [{ columns: ['A', 'B'], rows: [['1']] }]), /row 1 has 1 cells/);
  assert.throws(() => toDraftHtml('{{table1}}', [{ ...TABLE, highlight_rows: [9] }]), /row 9/);
});

test('Markdown tables: alignment, escaped pipes, uneven rows, and text that only looks like one', () => {
  const html = toDraftHtml('| A | B |\n|:--|--:|\n| a \\| b | 1 |\n| only |\n| x | y | z |');
  assert.deepEqual(cells(html), ['A', 'B', 'a | b', '1', 'only', '&nbsp;', 'x', 'y | z']);
  assert.match(html, /text-align:right">1</);
  assert.equal(toDraftHtml('a | b\nc | d'), 'a | b<br>c | d');
  assert.equal(toDraftHtml('Title\n---\ntext'), 'Title<br>---<br>text');
});

test('paragraphs around a table keep their spacing, and a styled or nested table is left alone', () => {
  const styled = '<table style="x"><tr><td><p>a</p><table><tr><td>in</td></tr></table></td></tr></table>';
  const html = toDraftHtml(`<p>One</p><p>Two</p>${styled}<p>Three</p>`);
  assert.ok(html.includes(styled));
  assert.ok(html.includes(`<div>One</div><div><br></div><div>Two</div><div><br></div>${styled}<br><div>Three</div>`), html);
});
