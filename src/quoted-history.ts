/**
 * Leaves out the history that a reply quotes when those messages are in the same conversation.
 * Without this, a thread of 20 replies repeats its first message 20 times.
 *
 * Nothing is dropped on a guess: a quoted line goes only if the same words, next to the same
 * neighbors, are in an earlier message. Answers typed between the quoted lines are therefore kept.
 */

const NOTE = '[Quoted history left out: those messages are in this conversation.]';
const NOTE_WITH_NEW_TEXT =
  '[Quoted history left out: those messages are in this conversation. Text that is only in the quote:]';

const WROTE = /^[>\s]*On [^\n]{5,200}(?:\n[^\n]{0,200}){0,2}?wrote:[ \t]*$/m;
const ORIGINAL_MESSAGE = /^[>\s]*-{2,} ?(?:Original|Forwarded) message ?-{2,}/im;
const OUTLOOK = /^[>\s]*From: [^\n]+\n+(?:[^\n]*\n+){0,2}?[>\s]*(?:Sent|Date|To|Subject): /m;
const HEADER_LINE = /^[>\s]*(?:From|Sent|Date|To|Cc|Bcc|Subject|Importance|Attachments?|Reply-To)\s*:/i;

/** Marks where an email starts, so that a short first line has a neighbor too. */
const START = '^';

const words = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');

/** The lines with words in them, without the "On ... wrote:" and "From: ..." lines. */
function contentLines(text: string): { line: string; words: string }[] {
  return text
    .replace(new RegExp(WROTE, 'gm'), '')
    .replace(new RegExp(ORIGINAL_MESSAGE, 'gim'), '')
    .split('\n')
    .filter((line) => !HEADER_LINE.test(line))
    .map((line) => ({ line: line.trim(), words: words(line) }))
    .filter((entry) => entry.words !== '');
}

export function withoutRepeatedHistory(text: string, earlier: string[]): string {
  const starts = [WROTE, ORIGINAL_MESSAGE, OUTLOOK].map((mark) => text.search(mark)).filter((at) => at !== -1);
  if (starts.length === 0 || earlier.length === 0) return text;
  const start = Math.min(...starts);

  const lines = contentLines(text.slice(start));
  const known = earlier.map((other) => ` ${START} ${contentLines(other).map((entry) => entry.words).join(' ')} `);
  const isKnown = (phrase: string) => known.some((other) => other.includes(` ${phrase} `));
  const isNew = lines.map(({ words: own }, i) => {
    // A short line such as "Yes" occurs anywhere, so it has to match together with a neighbor.
    if (own.split(' ').length >= 6) return !isKnown(own);
    const [before, after] = [lines[i - 1]?.words ?? START, lines[i + 1]?.words];
    return !isKnown(`${before} ${own}`) && !(after && isKnown(`${own} ${after}`));
  });

  const size = (entries: { words: string }[]) => entries.reduce((sum, entry) => sum + entry.words.length, 0);
  const fresh = lines.filter((_, i) => isNew[i]);
  // Mostly unknown: this quotes something from outside the conversation, so show it as it is.
  if (size(fresh) > size(lines) * 0.4) return text;

  const own = text.slice(0, start).trimEnd();
  if (fresh.length === 0) return `${own}\n\n${NOTE}`.trim();
  const shown = lines.flatMap(({ line }, i) => {
    if (!isNew[i]) return [];
    return i > 0 && !isNew[i - 1] ? [`> ${lines[i - 1].line}`, line] : [line];
  });
  return `${own}\n\n${NOTE_WITH_NEW_TEXT}\n${shown.join('\n')}`.trim();
}
