import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildInboxLines,
  clampWindow,
  deckUrl,
  formatChat,
  gray4Pack,
  hasMath,
  messagesUrl,
  normalizeBase,
  normalizeUser,
  paginate,
  parseDeck,
  parseDeckResponse,
  parseMessageFrame,
  parseMessages,
  normalizeBotToken,
  parseRuns,
  parseTelegramUpdates,
  scrollWindow,
  statusLine,
  telegramUpdatesUrl,
  tileRanges,
  tokenizeRuns,
  wrapLine,
  wsUrl,
} from '../../examples/pcheat-reader/pcheat-core.js';

test('normalizeBase adds a scheme and strips trailing slashes', () => {
  assert.equal(normalizeBase('pt.nguyenchinh.dev'), 'https://pt.nguyenchinh.dev');
  assert.equal(normalizeBase(' https://pt.nguyenchinh.dev/// '), 'https://pt.nguyenchinh.dev');
  assert.equal(normalizeBase('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(normalizeBase(''), '');
});

test('normalizeUser lowercases and rejects path-breaking names', () => {
  assert.equal(normalizeUser(' NDC '), 'ndc');
  assert.equal(normalizeUser('a/b'), '');
  assert.equal(normalizeUser(''), '');
  assert.equal(normalizeUser('x'.repeat(65)), '');
});

test('ws and deck URLs match the pcheat server contract', () => {
  assert.equal(wsUrl('https://x.dev', 'ndc'), 'wss://x.dev/ws?user=ndc&topics=deck');
  assert.equal(
    wsUrl('http://127.0.0.1:8080', 'ndc', 'deck,messages'),
    'ws://127.0.0.1:8080/ws?user=ndc&topics=deck%2Cmessages',
  );
  assert.equal(deckUrl('https://x.dev/', 'ndc', 1), 'https://x.dev/api/deck/ndc?t=1');
  assert.equal(messagesUrl('https://x.dev/', 'ndc', 6, 1), 'https://x.dev/api/messages/ndc?limit=6&t=1');
});

test('wrapLine breaks on spaces and keeps math atoms intact', () => {
  assert.deepEqual(wrapLine('short', 10), ['short']);
  assert.deepEqual(wrapLine('alpha beta gamma', 10), ['alpha beta', 'gamma']);
  assert.deepEqual(wrapLine('', 5), ['']);
  const wrapped = wrapLine('x $\\frac{a}{b}$ y', 8);
  assert.deepEqual(wrapped, ['x', '$\\frac{a}{b}$', 'y']);
  // No line may contain an odd number of delimiters (a split formula).
  for (const line of wrapped) assert.equal((line.match(/\$/g) ?? []).length % 2, 0);
});

test('wrapLine never cuts inside a LaTeX command', () => {
  const long = `SDR=\\frac{\\int_0^{f_c}G(f)df}{\\int_{f_c}^{\\infty}G(f)df}=\\frac{f_c}{8-f_c}`;
  for (const line of wrapLine(`$$${long}$$`, 20)) {
    assert.ok(!line.includes('\\fr') || line.includes('\\frac'), line);
    assert.equal((line.match(/\$/g) ?? []).length % 2, 0, line);
  }
});

test('paginate keeps page/screen mapping and reading order', () => {
  const pages = ['1A 2B 3C', 'line1\nline2'];
  const screens = paginate(pages, 20, 2);
  assert.equal(screens.length, 2);
  assert.deepEqual(screens[0], { text: '1A 2B 3C', pageIndex: 0, screenIndex: 0, screensInPage: 1 });
  assert.deepEqual(screens[1], { text: 'line1\nline2', pageIndex: 1, screenIndex: 0, screensInPage: 1 });
});

test('paginate splits a long page into multiple screens', () => {
  const page = Array.from({ length: 5 }, (_, i) => `row${i}`).join('\n');
  const screens = paginate([page], 20, 2);
  assert.equal(screens.length, 3);
  assert.equal(screens[0].text, 'row0\nrow1');
  assert.equal(screens[1].text, 'row2\nrow3');
  assert.equal(screens[2].text, 'row4');
  assert.ok(screens.every((s) => s.pageIndex === 0 && s.screensInPage === 3));
});

test('paginate keeps an empty page visible as one screen', () => {
  const screens = paginate([''], 20, 2);
  assert.equal(screens.length, 1);
  assert.equal(screens[0].text, '');
});

test('parseDeck accepts only deck frames with compiled pages', () => {
  const deck = parseDeck({
    type: 'deck',
    deck: { username: ' NDC ', compiled: ['1A 2B', '#MCQ\n1A 2B'] },
  });
  assert.deepEqual(deck, { username: 'ndc', pages: ['1A 2B', '#MCQ\n1A 2B'] });
  assert.equal(parseDeck({ type: 'message', message: {} }), null);
  assert.equal(parseDeck({ type: 'deck', deck: { username: 'ndc' } }), null);
  assert.equal(parseDeck('<html>'), null);
});

test('parseDeckResponse validates the REST body', () => {
  assert.deepEqual(parseDeckResponse({ ok: true, pages: ['a', 'b'] }), ['a', 'b']);
  assert.equal(parseDeckResponse({ ok: false }), null);
  assert.equal(parseDeckResponse({ ok: true, pages: 'x' }), null);
  assert.equal(parseDeckResponse(null), null);
});

test('parseMessages sorts oldest-first and drops malformed rows', () => {
  const list = parseMessages({
    ok: true,
    messages: [
      { from: 'b', text: 'two', ts: 2 },
      { from: 'a', text: 'one', ts: 1 },
      { from: 'c' },
    ],
  });
  assert.deepEqual(list, [
    { from: 'a', text: 'one', ts: 1 },
    { from: 'b', text: 'two', ts: 2 },
  ]);
  assert.equal(parseMessages({ ok: false }), null);
});

test('parseMessageFrame accepts only message frames', () => {
  assert.deepEqual(
    parseMessageFrame({ type: 'message', message: { from: 'a', to: 'ndc', text: 'hi', ts: 5 } }),
    { from: 'a', to: 'ndc', text: 'hi', ts: 5 },
  );
  assert.equal(parseMessageFrame({ type: 'deck', deck: {} }), null);
  assert.equal(parseMessageFrame({ type: 'message', message: {} }), null);
});

test('formatChat wraps and keeps the newest lines', () => {
  const messages = [
    { from: 'a', text: 'first message', ts: 1 },
    { from: 'b', text: 'second message that is longer', ts: 2 },
  ];
  assert.deepEqual(formatChat(messages, 4, 20), ['a: first message', 'b: second message', 'that is longer']);
  assert.deepEqual(formatChat(messages, 1, 20), ['…that is longer']);
  assert.deepEqual(formatChat([], 4), []);
});

test('buildInboxLines + clampWindow drive the auto-scrolling INBOX', () => {
  const messages = [
    { from: 'a', text: 'one', ts: 1 },
    { from: 'b', text: 'two', ts: 2 },
    { from: 'c', text: 'three', ts: 3 },
    { from: 'd', text: 'four', ts: 4 },
    { from: 'e', text: 'five', ts: 5 },
  ];
  const lines = buildInboxLines(messages, 40);
  assert.deepEqual(lines, ['a: one', 'b: two', 'c: three', 'd: four', 'e: five']);
  assert.deepEqual(clampWindow(lines, 99, 4), {
    lines: ['b: two', 'c: three', 'd: four', 'e: five'], start: 1, more: false, atEnd: true,
  });
  assert.deepEqual(clampWindow(lines, 0, 4), {
    lines: ['a: one', 'b: two', 'c: three', 'd: four'], start: 0, more: true, atEnd: false,
  });
  assert.deepEqual(clampWindow(['x'], 5, 4), { lines: ['x'], start: 0, more: false, atEnd: true });

  // Ticker steps: advance while lines remain, then stop at the newest line.
  const first = scrollWindow(lines, 0, 4);
  assert.equal(first.start, 1);
  assert.equal(first.more, false);
  assert.equal(first.atEnd, true);
  const stuck = scrollWindow(lines, first.start, 4);
  assert.equal(stuck.start, first.start);
  assert.equal(stuck.more, false);
});

test('formatChat marks a message that had to be cut', () => {
  const long = { from: 'q', text: 'word '.repeat(20).trim(), ts: 1 };
  const lines = formatChat([long], 2, 20);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('…'), lines[0]);
});

test('parseRuns separates inline and display math', () => {
  assert.deepEqual(parseRuns('x $a^2$ y'), [
    { content: 'x ', latex: false, display: false },
    { content: 'a^2', latex: true, display: false },
    { content: ' y', latex: false, display: false },
  ]);
  const display = parseRuns('$$\\frac{1}{2}$$');
  assert.equal(display.length, 1);
  assert.equal(display[0].display, true);
  assert.equal(hasMath('plain text'), false);
  assert.equal(hasMath('x $a$ y'), true);
});

test('tokenizeRuns keeps source spacing around inline math', () => {
  const tokens = tokenizeRuns(parseRuns('a $x$ b\nc'));
  assert.deepEqual(tokens, [
    { type: 'word', text: 'a', space: false },
    { type: 'math', tex: 'x', display: false, space: true },
    { type: 'word', text: 'b', space: true },
    { type: 'nl' },
    { type: 'word', text: 'c', space: false },
  ]);
});

test('gray4Pack packs two pixels per byte, high nibble first', () => {
  const rgba = new Uint8ClampedArray([
    255, 255, 255, 255, 0, 0, 0, 255,
    0, 0, 0, 255, 255, 255, 255, 255,
  ]);
  assert.deepEqual(Array.from(gray4Pack(rgba, 2, 2)), [0xf0, 0x0f]);
});

test('tileRanges covers the frame in bounded rows', () => {
  assert.deepEqual(tileRanges(350, 88), [
    { y: 0, height: 88 },
    { y: 88, height: 88 },
    { y: 176, height: 88 },
    { y: 264, height: 86 },
  ]);
});

test('bot token is validated and encoded into a simple GET', () => {
  const token = '123456789:AAETBqipTX8iNkEgv00cco9gslFNxytpxiM';
  assert.equal(normalizeBotToken(token), token);
  assert.equal(normalizeBotToken('not-a-token'), '');
  const url = telegramUpdatesUrl(token, 7, 20);
  assert.ok(url.startsWith('https://api.telegram.org/bot'));
  assert.match(url, /offset=7/);
  assert.match(url, /timeout=20/);
  assert.match(url, /allowed_updates=%5B%22message%22%5D/);
  assert.equal(telegramUpdatesUrl('bad', 0), '');
});

test('parseTelegramUpdates filters bots, empty text and other chats', () => {
  const body = {
    ok: true,
    result: [
      { update_id: 10, message: { text: 'hello', date: 100, from: { username: 'qa' }, chat: { id: 42 } } },
      { update_id: 11, message: { text: '', date: 101, chat: { id: 42 } } },
      { update_id: 12, message: { text: 'from bot', date: 102, from: { is_bot: true }, chat: { id: 42 } } },
      { update_id: 13, message: { text: 'other chat', date: 103, from: { first_name: 'X' }, chat: { id: 99 } } },
    ],
  };
  const parsed = parseTelegramUpdates(body, '42');
  assert.deepEqual(parsed.messages, [{ from: 'tg:qa', text: 'hello', ts: 100_000 }]);
  assert.equal(parsed.nextOffset, 14);
  assert.equal(parseTelegramUpdates({ ok: false }).messages.length, 0);
});

test('statusLine reports position, page and connection state', () => {
  assert.equal(
    statusLine({ index: 4, total: 40, pageIndex: 1, pageCount: 9, live: true }),
    'pcheat · 5/40 · p2/9 · LIVE',
  );
  assert.equal(
    statusLine({ index: 0, total: 0, pageIndex: 0, pageCount: 0, live: false, error: 'HTTP 502' }),
    'pcheat · 0/0 · OFFLINE',
  );
  assert.equal(
    statusLine({ index: 0, total: 3, pageIndex: 0, pageCount: 1, live: false }),
    'pcheat · 1/3 · p1/1 · WAIT',
  );
});
