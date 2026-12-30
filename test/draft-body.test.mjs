import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyWasStored, hasContent, htmlToText, toDraftHtml } from '../dist/draft-body.js';

test('text that Missive would delete is escaped', () => {
  const cases = {
    'Ping Dan <dan@example.com> now': 'Ping Dan &lt;dan@example.com> now',
    'see <PO number> here': 'see &lt;PO number&gt; here',
    'rates <$5 and > 3 a < b': 'rates &lt;$5 and > 3 a &lt; b',
    'x <a then more': 'x &lt;a then more',
    'x <!-- then more': 'x &lt;!-- then more',
    '<style>kept': 'kept',
    'a<!-- hidden -->b': 'ab',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(toDraftHtml(input), expected);
});

test('real HTML is left alone', () => {
  for (const html of [
    'Hi<br><br><a href="https://example.com?a=1&amp;b=2">link</a> <b>bold</b>',
    '<table style="x"><tr><td><p>a</p></td></tr></table>',
    '<div>One</div><div><br></div><div>Two</div>',
  ]) {
    assert.equal(toDraftHtml(html), html);
  }
});

test('plain-text line breaks and paragraphs keep their spacing', () => {
  assert.equal(toDraftHtml('Hi,\r\n\r\n<b>Bold</b>\nThanks'), 'Hi,<br><br><b>Bold</b><br>Thanks');
  assert.equal(toDraftHtml('<p>One</p><p class="x">Two</p>'), '<div>One</div><div><br></div><div class="x">Two</div>');
});

test('stored bodies are compared by their words', () => {
  const quote = '<div>On Monday, X wrote:</div><div class="missive_quote">My reply text</div>';
  assert.equal(bodyWasStored('My&nbsp;reply &rsquo;text', `<div>My reply ’text</div>${quote}`), true);
  assert.equal(bodyWasStored('My reply text', `<div class="missive_signature">Best</div>${quote}`), false);
  assert.equal(bodyWasStored('One two three four', 'One two'), false);
});

test('content and text helpers', () => {
  assert.equal(hasContent('<div>&nbsp;<br></div>'), false);
  assert.equal(hasContent('<img src="x">'), true);
  assert.equal(htmlToText('<p>a&amp;lt; &#8217;&#39;</p>'), "a&lt; ’'");
});
