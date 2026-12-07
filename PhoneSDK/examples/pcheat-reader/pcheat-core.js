/**
 * Pure helpers shared by the phone UI and the glasses HUD.
 *
 * No Bridge or DOM here, so this file also runs under `node --test`.
 *
 * Layout model: the firmware wraps text inside the given box, but it does not
 * scroll a text object. A deck page can be longer than the HUD, so the phone
 * pre-splits it into fixed character grids (TEXT_COLS x TEXT_ROWS) and the
 * buyer pages through those screens with the glasses button. Character counts
 * are deliberately conservative: the firmware font is not the browser font,
 * so a screen sized for exact pixel fit would clip on real hardware.
 */

export const TEXT_COLS = 54;
/** Full-screen deck: 13 text lines. Split layout reserves the chat pane above. */
export const TEXT_ROWS_FULL = 13;
export const TEXT_ROWS_SPLIT = 9;
export const TEXT_ROWS = TEXT_ROWS_FULL;

const USER_RE = /^[^\s/?#]+$/;

/** Trim, strip trailing slashes, add https:// when the scheme is missing. */
export function normalizeBase(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  return s;
}

export function normalizeUser(raw) {
  const u = String(raw ?? '').trim().toLowerCase();
  return USER_RE.test(u) && u.length <= 64 ? u : '';
}

/** http(s)://host -> ws(s)://host/ws?user=…&topics=… */
export function wsUrl(base, user, topics = 'deck') {
  return `${normalizeBase(base).replace(/^http/i, 'ws')}/ws?user=${encodeURIComponent(user)}&topics=${encodeURIComponent(topics)}`;
}

/** GET endpoint the server exposes for one-shot compiled pages. */
export function deckUrl(base, user, bust = Date.now()) {
  return `${normalizeBase(base)}/api/deck/${encodeURIComponent(user)}?t=${bust}`;
}

/** GET endpoint for the pcheat inbox (the chat pane). */
export function messagesUrl(base, user, limit = 6, bust = Date.now()) {
  return `${normalizeBase(base)}/api/messages/${encodeURIComponent(user)}?limit=${limit}&t=${bust}`;
}

// --- Telegram Bot API (same long-poll the Rokid TelegramGlasses app uses) ----
export function normalizeBotToken(raw) {
  const token = String(raw ?? '').trim();
  return /^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(token) ? token : '';
}

/** Simple GET (no custom headers -> no CORS preflight; Bot API sends `*`). */
export function telegramUpdatesUrl(token, offset = 0, timeout = 20) {
  const bot = normalizeBotToken(token);
  if (!bot) return '';
  return `https://api.telegram.org/bot${bot}/getUpdates?offset=${offset}&timeout=${timeout}` +
    `&allowed_updates=${encodeURIComponent('["message"]')}`;
}

/**
 * getUpdates body -> { messages:[{from,text,ts}], nextOffset }.
 * Skips bots, empty text and (when set) other chats; `chatId` may be empty to
 * accept any chat the bot sees.
 */
export function parseTelegramUpdates(json, chatId = '') {
  if (!json || json.ok !== true || !Array.isArray(json.result)) return { messages: [], nextOffset: null };
  const want = String(chatId ?? '').trim();
  const messages = [];
  let maxId = null;
  for (const update of json.result) {
    const id = Number(update?.update_id);
    if (Number.isFinite(id)) maxId = Math.max(maxId ?? 0, id);
    const message = update?.message;
    if (!message || typeof message.text !== 'string') continue;
    const text = message.text.trim();
    if (!text) continue;
    if (message.from && message.from.is_bot) continue;
    if (want && String(message.chat?.id ?? '') !== want) continue;
    const from = message.from?.username || message.from?.first_name || message.chat?.username || String(message.chat?.id ?? '?');
    messages.push({ from: `tg:${from}`, text, ts: Number(message.date ?? 0) * 1000 });
  }
  return { messages, nextOffset: maxId === null ? null : maxId + 1 };
}

/** {ok:true, messages:[…]} -> newest-last list of {from,text,ts}. */
export function parseMessages(json) {
  if (!json || typeof json !== 'object' || json.ok !== true || !Array.isArray(json.messages)) return null;
  return json.messages
    .filter((m) => m && typeof m.text === 'string')
    .map((m) => ({ from: String(m.from ?? ''), text: String(m.text), ts: Number(m.ts) || 0 }))
    .sort((a, b) => a.ts - b.ts);
}

/** WebSocket `{type:'message'}` frame -> {from,text,ts} or null. */
export function parseMessageFrame(frame) {
  if (!frame || frame.type !== 'message' || !frame.message) return null;
  const m = frame.message;
  if (typeof m.text !== 'string') return null;
  return { from: String(m.from ?? ''), to: String(m.to ?? ''), text: m.text, ts: Number(m.ts) || 0 };
}

/** Wrap every message into one flat line stream (for the INBOX ticker). */
export function buildInboxLines(messages, cols = 66) {
  const lines = [];
  for (const message of messages) {
    const body = String(message.text ?? '').replace(/\s+/g, ' ').trim();
    const label = message.from ? `${message.from}: ` : '';
    lines.push(...wrapLine(label + body, cols));
  }
  return lines;
}

/** One ticker step: advance the window by one line (clamped at the end). */
export function scrollWindow(lines, start, size) {
  return clampWindow(lines, start + 1, size);
}

/**
 * Visible window of `size` lines, clamped. `more` is true while lines remain
 * below the window (the ticker can still scroll down); `atEnd` is true once the
 * window reaches the newest line.
 */
export function clampWindow(lines, start, size) {
  const maxStart = Math.max(0, lines.length - size);
  const clamped = Math.min(Math.max(0, start), maxStart);
  return {
    lines: lines.slice(clamped, clamped + size),
    start: clamped,
    more: clamped < maxStart,
    atEnd: clamped >= maxStart,
  };
}

/**
 * Collapse messages into at most `maxLines` lines, newest kept. Whole
 * messages are preferred; a message that alone overflows keeps its tail so the
 * newest content is never cut off.
 */
export function formatChat(messages, maxLines = 4, cols = 66) {
  const blocks = messages.map((message) => {
    const body = String(message.text ?? '').replace(/\s+/g, ' ').trim();
    const label = message.from ? `${message.from}: ` : '';
    return wrapLine(label + body, cols);
  });
  const lines = [];
  let truncated = false;
  for (let i = blocks.length - 1; i >= 0 && lines.length < maxLines; i -= 1) {
    const block = blocks[i];
    if (lines.length === 0 && block.length > maxLines) {
      lines.unshift(...block.slice(-maxLines));
      truncated = true;
      break;
    }
    if (lines.length > 0 && lines.length + block.length > maxLines) break;
    lines.unshift(...block);
  }
  const kept = lines.slice(-maxLines);
  if (truncated && kept.length) kept[0] = `…${kept[0]}`;
  return kept;
}

// --- LaTeX runs (same delimiters the pcheat web editor uses) -----------------
export const LATEX_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([\s\S]+?)\$|\\\(([\s\S]+?)\\\)/g;

/** Split text into [{content, latex, display}] runs. */
export function parseRuns(text) {
  const runs = [];
  let last = 0;
  const source = String(text ?? '');
  for (const match of source.matchAll(LATEX_RE)) {
    const index = match.index ?? 0;
    if (index > last) runs.push({ content: source.slice(last, index), latex: false, display: false });
    const display = match[1] !== undefined || match[2] !== undefined;
    runs.push({ content: (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim(), latex: true, display });
    last = index + match[0].length;
  }
  if (last < source.length) runs.push({ content: source.slice(last), latex: false, display: false });
  return runs;
}

export function hasMath(text) {
  LATEX_RE.lastIndex = 0;
  const hit = LATEX_RE.test(String(text ?? ''));
  LATEX_RE.lastIndex = 0;
  return hit;
}

/**
 * Flatten runs into a flow of {type:'word'|'math'|'nl'} tokens that remember
 * whether source whitespace preceded them, so inline math keeps its spacing.
 */
export function tokenizeRuns(runs) {
  const tokens = [];
  let space = false;
  for (const run of runs) {
    if (run.latex) {
      tokens.push({ type: 'math', tex: run.content, display: run.display, space });
      space = false;
      continue;
    }
    const segments = String(run.content ?? '').split('\n');
    segments.forEach((segment, index) => {
      if (index > 0) { tokens.push({ type: 'nl' }); space = false; }
      for (const part of segment.split(/(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part)) { space = true; continue; }
        tokens.push({ type: 'word', text: part, space });
        space = false;
      }
    });
  }
  return tokens;
}

/**
 * Wrap one source line to `cols` characters. A `$…$` span is one atom and is
 * never cut, because splitting inside a LaTeX command (`\frac` -> `\fr`+`ac`)
 * turns a valid formula into a hard MathJax error. Display math gets its own
 * line; inline math that does not fit moves to the next line whole.
 */
export function wrapLine(line, cols = TEXT_COLS) {
  const raw = String(line ?? '').replace(/\r$/, '');
  if (raw.length <= cols) return [raw];

  const out = [];
  let current = '';
  const push = () => { out.push(current); current = ''; };

  for (const token of tokenizeRuns(parseRuns(raw))) {
    if (token.type === 'nl') { push(); continue; }
    if (token.type === 'math') {
      const atom = token.display ? `$$${token.tex}$$` : `$${token.tex}$`;
      if (token.display) {
        if (current) push();
        out.push(atom);
        continue;
      }
      const gap = current && token.space ? 1 : 0;
      if (current && current.length + gap + atom.length > cols) push();
      current += (current && gap ? ' ' : '') + atom;
      continue;
    }
    const gap = current && token.space ? 1 : 0;
    if (current && current.length + gap + token.text.length > cols) push();
    current += (current && gap ? ' ' : '') + token.text;
  }
  if (current || out.length === 0) out.push(current);
  return out;
}

/**
 * Split deck pages into HUD screens.
 * Returns [{ text, pageIndex, screenIndex, screensInPage }] in reading order.
 * A page without content still yields one empty screen so a cleared deck shows.
 */
export function paginate(pages, cols = TEXT_COLS, rows = TEXT_ROWS) {
  const screens = [];
  const list = Array.isArray(pages) ? pages : [];
  list.forEach((page, pageIndex) => {
    const lines = [];
    for (const raw of String(page ?? '').split('\n')) lines.push(...wrapLine(raw, cols));
    const chunks = [];
    for (let i = 0; i < lines.length; i += rows) {
      chunks.push(lines.slice(i, i + rows).join('\n').replace(/\s+$/, ''));
    }
    while (chunks.length > 1 && chunks[chunks.length - 1] === '') chunks.pop();
    if (chunks.length === 0) chunks.push('');
    chunks.forEach((text, screenIndex) => {
      screens.push({ text, pageIndex, screenIndex, screensInPage: chunks.length });
    });
  });
  return screens;
}

/** WebSocket frame -> { username, pages } or null for anything else. */
export function parseDeck(frame) {
  if (!frame || typeof frame !== 'object') return null;
  if (frame.type !== 'deck' || !frame.deck || !Array.isArray(frame.deck.compiled)) return null;
  return {
    username: String(frame.deck.username ?? '').trim().toLowerCase(),
    pages: frame.deck.compiled.map((p) => String(p ?? '')),
  };
}

/** GET /api/deck/:u body -> pages or null when the body is not a deck. */
export function parseDeckResponse(json) {
  if (!json || typeof json !== 'object' || json.ok !== true || !Array.isArray(json.pages)) return null;
  return json.pages.map((p) => String(p ?? ''));
}

/** One-line HUD footer. */
export function statusLine({ index, total, pageIndex, pageCount, live, error }) {
  const pos = total ? `${index + 1}/${total}` : '0/0';
  const page = total ? `p${pageIndex + 1}/${pageCount}` : '';
  const conn = live ? 'LIVE' : error ? 'OFFLINE' : 'WAIT';
  return ['pcheat', pos, page, conn].filter(Boolean).join(' · ');
}

/** RGBA pixels -> GRAY_4 nibbles (high nibble = even column), stride = ceil(w/2). */
export function gray4Pack(rgba, width, height) {
  const stride = Math.ceil(width / 2);
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const luma = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
      const level = Math.max(0, Math.min(15, Math.round((luma / 255) * 15)));
      const o = y * stride + (x >> 1);
      out[o] |= (x & 1) === 0 ? level << 4 : level;
    }
  }
  return out;
}

/** Split a frame into horizontal tile ranges of at most `maxRows` rows. */
export function tileRanges(height, maxRows) {
  const out = [];
  for (let y = 0; y < height; y += maxRows) out.push({ y, height: Math.min(maxRows, height - y) });
  return out;
}
