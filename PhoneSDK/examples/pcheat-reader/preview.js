import {
  formatChat,
  messagesUrl,
  paginate,
  parseDeckResponse,
  parseMessages,
  statusLine,
  TEXT_COLS,
  TEXT_ROWS_FULL,
  TEXT_ROWS_SPLIT,
  wrapLine,
} from './pcheat-core.js';
import { renderHud } from './hud-render.js';

const params = new URLSearchParams(location.search);
const want = params.get('find') ?? '';
const fixed = params.get('s');
const base = params.get('server') ?? 'https://pt.nguyenchinh.dev';
const user = params.get('user') ?? 'ndc';
const split = params.get('split') !== '0';
const chatParam = params.get('chat');
const pageParam = params.get('page');

const canvas = document.getElementById('hud');
const ctx = canvas.getContext('2d');
const caption = document.getElementById('caption');

async function main() {
  const [deckBody, inboxBody] = await Promise.all([
    fetch(`${base}/api/deck/${user}?t=${Date.now()}`).then((r) => r.json()).catch(() => null),
    fetch(messagesUrl(base, user, 6)).then((r) => r.json()).catch(() => null),
  ]);
  const pages = parseDeckResponse(deckBody) ?? [];
  const messages = parseMessages(inboxBody) ?? [];
  const screens = paginate(pages, TEXT_COLS, split ? TEXT_ROWS_SPLIT : TEXT_ROWS_FULL);
  let index = fixed !== null ? Number(fixed) : 0;
  if (want) {
    const hit = screens.findIndex((s) => s.text.toLowerCase().includes(want.toLowerCase()));
    if (hit >= 0) index = hit;
  }
  const screen = screens[index];
  // Match the plugin: preview chat lines go through the same wrapper (66 cols)
  // and keep only the last four lines, so the preview cannot hide clipping.
  const chatLines = chatParam !== null
    ? chatParam.split('|').flatMap((line) => wrapLine(line, 66)).slice(-4)
    : formatChat(messages, 4);
  const pageText = pageParam !== null ? pageParam : screen?.text ?? 'pcheat\n(chưa có deck)';

  const { tiles } = await renderHud({
    page: pageText,
    chatLines,
    status: statusLine({
      index,
      total: screens.length,
      pageIndex: screen?.pageIndex ?? 0,
      pageCount: Math.max(pages.length, 1),
      live: true,
    }),
    split,
  });

  const image = ctx.createImageData(600, 350);
  for (const tile of tiles) {
    for (let row = 0; row < tile.height; row += 1) {
      for (let x = 0; x < tile.width; x += 1) {
        const packed = tile.pixels[row * tile.stride + (x >> 1)];
        const level = (x & 1) === 0 ? packed >> 4 : packed & 0x0f;
        const value = level * 17;
        const target = ((tile.y + row) * 600 + x) * 4;
        image.data[target] = 0;
        image.data[target + 1] = value;
        image.data[target + 2] = 0;
        image.data[target + 3] = 255;
      }
    }
  }
  ctx.putImageData(image, 0, 0);

  caption.textContent =
    `deck ${user}: ${pages.length} pages, ${screens.length} screens, split=${split}\n` +
    `screen ${index + 1}/${screens.length} · page ${(screen?.pageIndex ?? 0) + 1}/${pages.length} · bitmap tiles ${tiles.length}\n` +
    `--- inbox ---\n${chatLines.join('\n') || '(trống)'}\n--- deck screen text ---\n${screen?.text ?? ''}`;
}

main().catch((error) => {
  caption.textContent = `ERR ${error && error.message ? error.message : error}`;
  document.title = 'ERR';
});
